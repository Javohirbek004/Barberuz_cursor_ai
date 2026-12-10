/**
 * Telegram Bot Handler for @Barberuz_yordamchi_bot
 *
 * Deep-link formats:
 *  Registration : https://t.me/BARBERUZ_YORDAMCHI_BOT?start=reg_{uuid}_{lang}
 *  Login        : https://t.me/BARBERUZ_YORDAMCHI_BOT?start=auth_{code}_{lang}
 *  Password reset: https://t.me/BARBERUZ_YORDAMCHI_BOT?start=reset_password
 *  Phone update : https://t.me/BARBERUZ_YORDAMCHI_BOT?start=update_phone
 *  Client link : https://t.me/BARBERUZ_YORDAMCHI_BOT?start=client_{clientId}
 *                 or start=update_phone_<barberSlug> to return to that page
 *
 * Registration flow:
 *  1. /start reg_{uuid}_{lang}  → look up the waiting signup (or an existing user) → ask phone
 *  2. User shares contact       → create the account if it is still waiting, else mark it verified
 *  3. Send "Raqamingiz tasdiqlandi!" with the inline "Ilovaga kirish" button only
 *  4. Frontend polls /api/auth/telegram-status/:userId → redirects to /dashboard
 *
 * Login flow:
 *  1. /start auth_{code}_{lang} → always ask for phone number
 *  2. Contact received → match by phone in DB
 *     a) Found  → store token in pendingLoginResults → send "Sahifangiz topildi" + button
 *     b) Not found → send "ro'yxatdan o'tmagan" + registration link
 *  3. Frontend polls /api/auth/telegram-login-status/{code} → gets token → redirects
 */

import { randomBytes } from "crypto";
import { db, usersTable, bookingSessionsTable, bookingsTable, clientsTable, phoneUpdateIntentsTable } from "@workspace/db";
import { eq, and, isNull, ne, desc, sql, gte, inArray } from "drizzle-orm";
import { syncClientMetrics } from "./client-metrics";
import { findClientByPhone } from "./client-lookup";
import { BotPhoneTakenError, findBarberBySharedContact, planSharedBarberPhone } from "./barber-contact-phone";
import { normalizePhone, phoneKey } from "./phone";
import { generateToken, makePasswordHash, signAppEntry } from "./auth";
import { barberEntryMarkup, barberEntryState, type BarberEntryKeyboard } from "./barber-entry-keyboard";
import { bindBarberTelegramChat } from "./barber-telegram";
import { bumpSessionEpoch, clearSignedOut } from "./session-epoch";
import { consumeRateLimit } from "./rate-limit";
import {
  callbackBookingId,
  handleClientCancel,
  handleClientCancelNo,
  handleClientCancelYes,
  handleClientConfirm,
  isClientCallback,
  deliverBookingReceipt,
  notifyClientOfBarberChange,
  clientReceiptMessage,
  clientMenuKeyboard,
  normalizeCancelLimit,
  rebookUrl,
  sendReminderPreview,
} from "./client-notifications";
import { getTelegramBotToken, getTelegramBotUsername, hasLearnedBotUsername, publicAppUrl, rememberBotUsername, webhookSecretToken } from "./telegram-token";
import {
  asClientLang,
  ct,
  menuKind,
  PHONE_BUTTON_ALT_RU,
  PHONE_BUTTON_ALT_UZ,
  PHONE_BUTTON_RU,
  PHONE_BUTTON_UZ,
  serviceLabel,
  type ClientLang,
} from "./client-lang";
import {
  bindPendingToChat,
  createUserFromPending,
  findPendingByChat,
  getLivePendingRegistration,
} from "./pending-registration";

function getToken(): string {
  return getTelegramBotToken();
}

/**
 * Returns the base URL for the frontend app (people-facing site).
 */
function getAppUrl(): string {
  return publicAppUrl();
}

function publicSiteUrl(): string {
  return getAppUrl();
}

// ──────────────────────────────────────────────────────────────
// In-memory state maps
// ──────────────────────────────────────────────────────────────

/** Registration: chatId → userId (waiting for contact share) */
const pendingVerifications = new Map<number, string>();
/** Chat that opened the app's Ulash link and still needs to share its number. */
const pendingBotConnect = new Map<number, string>();

/** Barber member invite: chatId → userId (waiting for contact share) */
const pendingBarberVerifications = new Map<number, { userId: string; name: string; shopName: string }>();

/** Login step 1: chatId → { code, lang, step } */
const pendingAuthLogins = new Map<number, { code: string; lang: string; step: "phone" }>();

/** No-payload /start: chatId → timestamp — waiting for phone share to identify user */
const pendingNoPayloadLogins = new Map<number, Date>();

/** Customer booking phone verification: chatId → sessionId */
const pendingBookingVerifications = new Map<number, string>();
/** Client link (QR / invite): chatId → clientId, waiting for the phone share. */
const pendingClientInvites = new Map<number, string>();
const bookingPromptMessageIds = new Map<number, number[]>();

const APP_ENTRY_BUTTON = "🌐 Ilovaga kirish";
const registrationPromptIds = new Map<number, number[]>();

function rememberRegistrationPrompt(chatId: number, messageId: number | undefined) {
  if (!messageId) return;
  const ids = registrationPromptIds.get(chatId) ?? [];
  ids.push(messageId);
  registrationPromptIds.set(chatId, ids);
}

async function deleteRegistrationPrompts(chatId: number) {
  const ids = registrationPromptIds.get(chatId) ?? [];
  registrationPromptIds.delete(chatId);
  await Promise.all(ids.map((messageId) =>
    callTelegram("deleteMessage", { chat_id: chatId, message_id: messageId }),
  ));
}

function clientReplyKeyboard(lang: ClientLang = "uz") {
  return clientMenuKeyboard(lang);
}

async function clientChatLang(chatId: number): Promise<ClientLang> {
  const [row] = await db.select({ clientLang: bookingsTable.clientLang }).from(bookingsTable)
    .where(eq(bookingsTable.clientTelegramId, String(chatId)))
    .orderBy(desc(bookingsTable.createdAt))
    .limit(1);
  return asClientLang(row?.clientLang);
}

function rememberBookingPrompt(chatId: number, messageId: number | undefined) {
  if (!messageId) return;
  const ids = bookingPromptMessageIds.get(chatId) ?? [];
  ids.push(messageId);
  bookingPromptMessageIds.set(chatId, ids);
}

async function deleteBookingPrompts(chatId: number) {
  const ids = bookingPromptMessageIds.get(chatId) ?? [];
  bookingPromptMessageIds.delete(chatId);
  for (const messageId of ids) {
    await callTelegram("deleteMessage", { chat_id: chatId, message_id: messageId });
  }
}

/** Client phone refresh: telegram user id → barber page to reopen */
const pendingPhoneUpdates = new Map<string, { slug: string | null; at: number }>();
const PHONE_UPDATE_TTL_MS = 30 * 60 * 1000;

type PasswordResetState =
  | { step: "phone"; expiresAt: number }
  | { step: "new_password"; userId: string; phone: string; expiresAt: number }
  | { step: "confirm_password"; userId: string; firstPassword: string; phone: string; expiresAt: number };

const RESET_TTL_MS = 10 * 60 * 1000;
const pendingPasswordResets = new Map<number, PasswordResetState>();

/** Login result: code → { token, userId, expiresAt } (kept 10 min so polling doesn't miss) */
interface LoginResult {
  token: string;
  userId: string;
  expiresAt: number;
}
const pendingLoginResults = new Map<string, LoginResult>();

/** Secure login tokens: token → { userId, expiresAt } — single use, 5 min */
const loginTokens = new Map<string, { userId: string; expiresAt: number }>();

/** Called by auth route to store a secure login token before sending deep link */
export function storeLoginToken(token: string, userId: string, ttlMs = 5 * 60 * 1000) {
  loginTokens.set(token, { userId, expiresAt: Date.now() + ttlMs });
}

function consumeLoginToken(token: string): string | null {
  const entry = loginTokens.get(token);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { loginTokens.delete(token); return null; }
  loginTokens.delete(token); // single use
  return entry.userId;
}

/** Exported: called by the auth route to check polling */
export function getTelegramLoginResult(code: string): LoginResult | null {
  const result = pendingLoginResults.get(code);
  if (!result) return null;
  if (Date.now() > result.expiresAt) {
    pendingLoginResults.delete(code);
    return null;
  }
  return result;
}

function getPasswordReset(chatId: number): PasswordResetState | null {
  const pending = pendingPasswordResets.get(chatId);
  if (!pending) return null;
  if (Date.now() > pending.expiresAt) {
    pendingPasswordResets.delete(chatId);
    return null;
  }
  return pending;
}

async function findUserByPhone(phone: string) {
  return findBarberBySharedContact(phone);
}

function phoneFields(plan: { botPhone: string | null; publicPhone?: string }) {
  return {
    ...(plan.botPhone ? { botPhone: plan.botPhone } : {}),
    ...(plan.publicPhone ? { phone: plan.publicPhone } : {}),
  };
}

function formatPhoneForUser(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  const local = digits.startsWith("998") ? digits.slice(3) : digits;
  const nine = local.slice(0, 9);
  if (nine.length < 9) {
    return phone.startsWith("+") ? phone : `+${digits || phone}`;
  }
  return `+998 ${nine.slice(0, 2)} ${nine.slice(2, 5)}-${nine.slice(5, 7)}-${nine.slice(7, 9)}`;
}

async function sendPhoneAlreadyRegistered(
  chatId: number,
  existing: { id: string; phone: string | null },
  sharedPhone: string,
) {
  pendingVerifications.delete(chatId);
  pendingPasswordResets.set(chatId, {
    step: "new_password",
    userId: existing.id,
    phone: existing.phone || sharedPhone,
    expiresAt: Date.now() + RESET_TTL_MS,
  });
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text:
      "\uD83D\uDCF1 <b>Ushbu telefon raqami allaqachon ro\u02BByxatdan o\u02BBtgan!</b>\n\n" +
      "Siz tizimda mavjudsiz. Profilingizga kirish uchun <b>\"\uD83D\uDD11 Kirish sahifasiga o\u02BBtish\"</b> tugmasini bosing.\n\n" +
      "\uD83D\uDCA1 <i>Agar parolingizni unutgan bo\u02BBlsangiz, shunchaki yangi parolingizni shu yerga yuboring, uni yangilab beramiz.</i>",
    parse_mode: "HTML",
    reply_markup: {
      remove_keyboard: true,
      inline_keyboard: [[
        {
          text: "\uD83D\uDD11 Kirish sahifasiga o\u02BBtish",
          url: `${getAppUrl()}/login`,
        },
      ]],
    },
  });
}

function beginPasswordReset(chatId: number) {
  pendingAuthLogins.delete(chatId);
  pendingNoPayloadLogins.delete(chatId);
  pendingVerifications.delete(chatId);
  pendingPasswordResets.set(chatId, { step: "phone", expiresAt: Date.now() + RESET_TTL_MS });
}

async function handlePasswordResetStart(chatId: number) {
  if (!consumeRateLimit(`reset:${chatId}`, 5, 60 * 60 * 1000)) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Ko'p urinish. Iltimos, keyinroq qayta urinib ko'ring.",
    });
    return;
  }
  beginPasswordReset(chatId);
  log("password_reset_start", { chatId });
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: "\uD83D\uDCF1 Profilingizga kirish uchun pastdagi 'Raqamni yuborish' tugmasini bosing:",
    reply_markup: {
      keyboard: [[{ text: "\uD83D\uDCF1 Telefon raqamni yuborish", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

async function handlePasswordResetContact(chatId: number, phone: string | null) {
  if (!phone) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Raqam olinmadi. Iltimos, pastdagi tugma orqali raqamingizni yuboring.",
    });
    return;
  }

  const foundUser = await findUserByPhone(phone);
  if (!foundUser) {
    pendingPasswordResets.delete(chatId);
    log("password_reset_not_found", { chatId });
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "\u274C Ushbu telefon raqamiga ochilgan profil topilmadi! Siz hali ro\u02BByxatdan o\u02BBtmagan bo\u02BBlishingiz mumkin.",
      reply_markup: {
        remove_keyboard: true,
        inline_keyboard: [[
          { text: "\uD83D\uDCDD Ro\u02BByxatdan o\u02BBtish", url: `${publicSiteUrl()}/register` },
        ]],
      },
    });
    return;
  }

  pendingPasswordResets.set(chatId, {
    step: "new_password",
    userId: foundUser.id,
    phone: foundUser.phone || phone,
    expiresAt: Date.now() + RESET_TTL_MS,
  });
  const userName = foundUser.name || "Barber";
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text:
      `\uD83D\uDC64 ${userName}, profilingiz topildi va tasdiqlandi! \u2705\n\n` +
      `Endi profilingiz uchun yangi parolingizni o\u02BBylab toping va shu yerga yuboring (kamida 6 ta belgi):`,
    reply_markup: { remove_keyboard: true },
  });
}

async function handlePasswordResetText(
  chatId: number,
  pending: PasswordResetState,
  rawText: string,
) {
  const text = rawText.trim();

  if (pending.step === "phone") {
    await handlePasswordResetStart(chatId);
    return;
  }

  if (pending.step === "new_password") {
    if (text.length < 6) {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "\u26A0\uFE0F Parol juda qisqa! Parol eng kamida 6 ta belgidan iborat bo\u02BBlishi kerak. Qaytadan kiriting:",
      });
      return;
    }
    if (text.length > 128) {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "\u26A0\uFE0F Parol juda uzun. Iltimos, qisqaroq parol kiriting:",
      });
      return;
    }
    pendingPasswordResets.set(chatId, {
      step: "confirm_password",
      userId: pending.userId,
      firstPassword: text,
      phone: pending.phone,
      expiresAt: Date.now() + RESET_TTL_MS,
    });
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "\uD83D\uDD04 Parolni tasdiqlash uchun qayta kiriting:",
    });
    return;
  }

  if (text !== pending.firstPassword) {
    pendingPasswordResets.set(chatId, {
      step: "new_password",
      userId: pending.userId,
      phone: pending.phone,
      expiresAt: Date.now() + RESET_TTL_MS,
    });
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "\u274C Parollar bir-biriga mos kelmadi. Qaytadan boshidan kiriting:",
    });
    return;
  }

  try {
    await db
      .update(usersTable)
      .set({ passwordHash: await makePasswordHash(text), updatedAt: new Date() })
      .where(eq(usersTable.id, pending.userId));
    await bumpSessionEpoch(pending.userId);
  } catch (err) {
    console.error("[TelegramBot] Password reset update failed:", err);
    pendingPasswordResets.delete(chatId);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Xatolik yuz berdi. Iltimos, keyinroq qayta urinib ko\u02BBring.",
    });
    return;
  }

  pendingPasswordResets.delete(chatId);
  log("password_reset_done", { chatId, userId: pending.userId });
  const shownPhone = formatPhoneForUser(pending.phone);
  const [account] = await db
    .select({ name: usersTable.name, username: usersTable.username })
    .from(usersTable)
    .where(eq(usersTable.id, pending.userId))
    .limit(1);
  const loginName = (account?.name || account?.username || "").trim();
  const loginParams = new URLSearchParams({ reset: "success" });
  if (loginName) loginParams.set("name", loginName);
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text:
      `\uD83C\uDF89 Parolingiz muvaffaqiyatli yangilandi! \u2705\n\n` +
      `\uD83D\uDCF1 Profilingizga kirish uchun pastdagi "\uD83D\uDD11 Kirish sahifasiga o\u02BBtish" tugmasini bosing hamda kirish oynasiga ${shownPhone} telefon raqamingiz va yangi parolingizni kiritib profilingizga kiring.`,
    reply_markup: {
      inline_keyboard: [[
        {
          text: "\uD83D\uDD11 Kirish sahifasiga o\u02BBtish",
          url: `${getAppUrl()}/login?${loginParams.toString()}`,
        },
      ]],
    },
  });
}

// ──────────────────────────────────────────────────────────────
// Telegram API helpers
// ──────────────────────────────────────────────────────────────

async function callTelegram(
  method: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const token = getToken();
  if (!token) {
    console.error("[TelegramBot] TELEGRAM_BOT_TOKEN is not set");
    return null;
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json() as Record<string, unknown>;
    if (!json["ok"]) {
      console.error(`[TelegramBot] ${method} failed:`, JSON.stringify(json));
    }
    return json;
  } catch (err) {
    console.error(`[TelegramBot] Network error calling ${method}:`, err);
    return null;
  }
}

// ──────────────────────────────────────────────────────────────
// URL validation + Debug logging
// ──────────────────────────────────────────────────────────────

function validateAppUrl(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    const host = parsed.hostname;
    return (
      parsed.protocol === "http:" &&
      (host === "localhost" || host === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

/**
 * Build a login URL using the tg_code polling mechanism.
 * Generates a one-time code, stores the login result in pendingLoginResults,
 * and returns a URL with ?tg_code=CODE. Login.tsx polls the API with this code
 * and auto-logs in — no token exposed in the URL.
 */
async function buildLoginUrl(userId: string): Promise<string> {
  const base = getAppUrl();
  const code = randomBytes(8).toString("hex"); // 16-char hex code
  const url = `${base}/login?tg_code=${code}`;
  if (!validateAppUrl(url)) return "";
  await clearSignedOut(userId);
  const [account] = await db
    .select({ sessionEpoch: usersTable.sessionEpoch })
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);
  // Only store in pendingLoginResults after confirming the URL is valid
  const token = generateToken(userId, 7 * 24 * 60 * 60, account?.sessionEpoch ?? 0);
  pendingLoginResults.set(code, {
    token,
    userId,
    expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
  });
  return url;
}

type LogAction =
  | "reg_start" | "reg_contact" | "reg_verified"
  | "login_start" | "login_success" | "login_cancelled"
  | "login_token_expired"
  | "barber_invite_start" | "barber_invite_verified"
  | "booking_start" | "booking_confirmed"
  | "barber_notified" | "barber_no_telegram"
  | "barber_notification_error"
  | "notification_already_sent"
  | "cancel_confirm_prompt" | "booking_cancelled" | "booking_cancelled_by_customer"
  | "cancel_client_notified"
  | "direct_booking_notified" | "direct_booking_notify_error"
  | "booking_contact_recovered"
  | "reminder_sent"
  | "password_reset_start"
  | "password_reset_not_found"
  | "password_reset_done"
  | "phone_update_start"
  | "phone_update_done"
  | "phone_update_rejected";

function log(
  action: LogAction,
  ctx: Partial<{
    chatId: number;
    telegramUserId: string;
    barberId: string;
    bookingId: string;
    sessionId: string;
    userId: string;
    url: string;
    phone: string;
    error: string;
  }>,
) {
  console.log(`[Bot:${action}]`, JSON.stringify(ctx));
}

// ──────────────────────────────────────────────────────────────
// Message senders — Registration flow
// ──────────────────────────────────────────────────────────────

function botConnectText(name: string | null | undefined): string {
  const clean = (name || "").replace(/\s+/g, " ").trim();
  const hello = clean ? `\uD83D\uDC4B Salom, ${clean}!` : "\uD83D\uDC4B Salom!";
  return (
    `${hello} Zumio\u2019ga xush kelibsiz.\n\n` +
    `Barber profilingizga Telegram botni ulash uchun pastdagi \u00ABRaqamni yuborish\u00BB tugmasini bosing va raqamingizni yuboring. \uD83D\uDC47`
  );
}

async function sendBotConnectAsk(chatId: number, name: string | null | undefined) {
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: botConnectText(name),
    reply_markup: {
      keyboard: [[{ text: "Raqamni yuborish", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

async function sendBotConnectDone(chatId: number, userId: string) {
  const text = "Telegram bot muvaffaqiyatli ulandi. \u2705\n\nEndi yangi bronlar, bekor qilingan navbatlar va eslatmalar sizga darhol shu yerdan yuboriladi.";
  const backUrl = `${getAppUrl()}/dashboard?entry=${encodeURIComponent(signAppEntry(userId))}&bot=ulandi`;
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: {
      inline_keyboard: [[{ text: "Ilovaga qaytish", web_app: { url: backUrl } }]],
    },
  });
}

function tashkentNowStamp(): { date: string; time: string } {
  const shifted = new Date(Date.now() + 5 * 60 * 60 * 1000);
  const date = shifted.toISOString().slice(0, 10);
  const time = `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
  return { date, time };
}

function barberDisplayName(barber?: { name?: string | null; brandName?: string | null }): string {
  return barber?.name?.trim() || barber?.brandName?.trim() || "usta";
}

/** "Mijoz #3" / "Клиент #7" is a placeholder the app writes when nobody typed a name. */
const TEMPORARY_CLIENT_NAME = /^(?:mijoz|клиент)\s*#\s*\d+$/i;

function realClientName(value: string | null | undefined): string {
  const name = (value || "").trim();
  if (!name || TEMPORARY_CLIENT_NAME.test(name)) return "";
  return name;
}

/** The phone button Telegram shows above the text field. */
function contactKeyboard() {
  return {
    keyboard: [[{ text: "\uD83D\uDCF1 Raqamni yuborish", request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

async function sendClientInviteAsk(chatId: number, barberName: string) {
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: `Assalomu alaykum! Sartaroshingiz ${barberName} bilan bog‘lanish, qayta bron qilish va navbat eslatmalarini olish uchun pastdagi «Raqamni yuborish» tugmasini bosib, raqamingizni yuboring.`,
    reply_markup: contactKeyboard(),
  });
}

/** The next visit this client still has, or null when nothing is ahead. */
async function nextActiveBooking(clientId: string) {
  const now = tashkentNowStamp();
  const [active] = await db.select().from(bookingsTable).where(and(
    eq(bookingsTable.clientId, clientId),
    isNull(bookingsTable.deletedAt),
    inArray(bookingsTable.status, ["pending", "confirmed"]),
    sql`(${bookingsTable.date} > ${now.date} OR (${bookingsTable.date} = ${now.date} AND left(${bookingsTable.startTime}, 5) >= ${now.time}))`,
  )).orderBy(bookingsTable.date, bookingsTable.startTime).limit(1);
  return active ?? null;
}

async function sendClientLinked(chatId: number, clientName: string, barberName: string, active: typeof bookingsTable.$inferSelect | null) {
  const lang = active ? asClientLang(active.clientLang) : await clientChatLang(chatId);
  const lines = [
    ct(
      lang,
      `Assalomu alaykum${clientName ? `, ${clientName}` : ""}! Sartaroshingiz ${barberName} bilan muvaffaqiyatli bog‘landingiz ✅`,
      `Здравствуйте${clientName ? `, ${clientName}` : ""}! Вы успешно связаны с мастером ${barberName} ✅`,
    ),
  ];
  if (active) {
    lines.push(
      "",
      ct(lang, "Sizning faol broningiz:", "Ваша активная запись:"),
      `📅 ${ct(lang, "Sana", "Дата")}: ${clientDateLabel(active.date, lang)}`,
      `⏰ ${ct(lang, "Vaqti", "Время")}: ${active.startTime.slice(0, 5)}`,
      `✂️ ${ct(lang, "Xizmat", "Услуга")}: ${active.serviceName?.trim() || ct(lang, "Xizmat", "Услуга")}`,
      "",
      ct(lang, "Endi barcha bronlaringizni kuzatib borishingiz, eslatmalar olishingiz va 24/7 navbatga yozilishingiz mumkin!", "Теперь вы можете следить за записями, получать напоминания и записываться в любое время."),
      ct(lang, "💡 Eslatma: Qabul vaqti haqida eslatmalar olish uchun botni o‘chirmang (bloklamang).", "💡 Не удаляйте и не блокируйте бот, чтобы получать напоминания о записях."),
    );
  } else {
    lines.push(
      "",
      ct(lang, "Endi barcha bronlaringizni kuzatib borishingiz, qabul vaqti haqida eslatmalar olishingiz hamda istalgan vaqtda 24/7 navbatga yozilishingiz mumkin!", "Теперь вы можете следить за записями, получать напоминания и записываться в любое время."),
      ct(lang, "💡 Eslatma: Kelgusi bronlaringiz haqida xabardor bo‘lish uchun botni o‘chirmang (bloklamang).", "💡 Не удаляйте и не блокируйте бот, чтобы получать новости о следующих записях."),
    );
  }
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    reply_markup: clientReplyKeyboard(lang),
  });
}

async function handleClientInviteStart(
  chatId: number,
  clientId: string,
  from?: Record<string, unknown>,
) {
  const [client] = await db.select().from(clientsTable).where(eq(clientsTable.id, clientId)).limit(1);
  if (!client) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Mijoz topilmadi. Sartaroshdan yangi havola so‘rang.",
    });
    return;
  }
  const [barber] = await db.select().from(usersTable).where(eq(usersTable.id, client.barberId)).limit(1);
  const barberName = barberDisplayName(barber);

  // A client who already shared a number keeps the link; ask again only when the phone is missing.
  if (client.telegramId && client.phone && client.telegramId === String(from?.id || chatId)) {
    pendingClientInvites.delete(chatId);
    await sendClientLinked(chatId, realClientName(client.name), barberName, await nextActiveBooking(client.id));
    return;
  }

  pendingClientInvites.set(chatId, client.id);
  await sendClientInviteAsk(chatId, barberName);
}

/** Two client cards of one barber with the same number are one person: bookings and history move to the kept card. */
async function mergeClientCards(keepId: string, extraId: string, barberId: string): Promise<void> {
  try {
    const [keep] = await db.select().from(clientsTable).where(eq(clientsTable.id, keepId)).limit(1);
    const [extra] = await db.select().from(clientsTable).where(eq(clientsTable.id, extraId)).limit(1);
    if (!keep || !extra) return;

    const notes = [keep.notes, extra.notes]
      .map((part) => (part || "").trim())
      .filter((part, index, list) => part.length > 0 && list.indexOf(part) === index);

    await db.transaction(async (tx) => {
      await tx.update(bookingsTable)
        .set({ clientId: keepId })
        .where(eq(bookingsTable.clientId, extraId));
      await tx.update(clientsTable)
        .set({
          visitCount: keep.visitCount + extra.visitCount,
          totalSpent: String(Number(keep.totalSpent) + Number(extra.totalSpent)),
          lastVisit: keep.lastVisit && extra.lastVisit
            ? (keep.lastVisit > extra.lastVisit ? keep.lastVisit : extra.lastVisit)
            : keep.lastVisit ?? extra.lastVisit,
          notes: notes.length ? notes.join("\n") : null,
          status: keep.status === "blacklist" || extra.status === "blacklist" ? "blacklist" : keep.status,
          updatedAt: new Date(),
        })
        .where(eq(clientsTable.id, keepId));
      await tx.delete(clientsTable).where(eq(clientsTable.id, extraId));
    });
    await syncClientMetrics(keepId, barberId);
  } catch (err) {
    console.warn("[ClientInvite] card merge skipped:", (err as Error).message);
  }
}

async function handleClientInviteContact(
  chatId: number,
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
  contactName: string,
  from?: Record<string, unknown>,
) {
  const clientId = pendingClientInvites.get(chatId);
  if (!clientId) return;
  const [client] = await db.select().from(clientsTable).where(eq(clientsTable.id, clientId)).limit(1);
  if (!client) {
    pendingClientInvites.delete(chatId);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Mijoz topilmadi. Sartaroshdan yangi havola so‘rang.",
    });
    return;
  }
  const [barber] = await db.select().from(usersTable).where(eq(usersTable.id, client.barberId)).limit(1);

  const savedPhone = normalizePhone(phone) || normalizePhone(client.phone);
  let card = client;
  if (savedPhone) {
    const sameNumber = await findClientByPhone(client.barberId, savedPhone, client.id);
    if (sameNumber) {
      // The number already has a card with this barber's history: keep that card, move the
      // invite card's bookings onto it, and delete the extra so one person stays one card.
      await db.update(clientsTable).set({
        phone: savedPhone,
        telegramId: tgUserId,
        ...(tgUsername ? { telegramUsername: tgUsername } : {}),
        updatedAt: new Date(),
      }).where(eq(clientsTable.id, sameNumber.id));
      await mergeClientCards(sameNumber.id, client.id, client.barberId);
      const [kept] = await db.select().from(clientsTable).where(eq(clientsTable.id, sameNumber.id)).limit(1);
      if (kept) card = kept;
    } else {
      await db.update(clientsTable).set({
        phone: savedPhone,
        telegramId: tgUserId,
        ...(tgUsername ? { telegramUsername: tgUsername } : {}),
        updatedAt: new Date(),
      }).where(eq(clientsTable.id, client.id));
    }
  } else {
    await db.update(clientsTable).set({
      telegramId: tgUserId,
      ...(tgUsername ? { telegramUsername: tgUsername } : {}),
      updatedAt: new Date(),
    }).where(eq(clientsTable.id, client.id));
  }

  await db.update(bookingsTable).set({
    clientTelegramId: tgUserId,
  }).where(and(
    eq(bookingsTable.clientId, card.id),
    isNull(bookingsTable.deletedAt),
    inArray(bookingsTable.status, ["pending", "confirmed"]),
  ));

  const active = await nextActiveBooking(card.id);
  pendingClientInvites.delete(chatId);

  const firstName = typeof from?.first_name === "string" ? from.first_name.trim() : "";
  // "Mijoz #3" is a placeholder, not a name: fall back to the contact, then the Telegram profile.
  const name = realClientName(card.name) || realClientName(contactName) || firstName;
  await sendClientLinked(chatId, name, barberDisplayName(barber), active);
}

async function findOtherBarberByTelegram(chatId: number, userId: string) {
  const [row] = await db
    .select({ id: usersTable.id, name: usersTable.name, username: usersTable.username })
    .from(usersTable)
    .where(and(
      eq(usersTable.telegramId, String(chatId)),
      isNull(usersTable.deletedAt),
      ne(usersTable.id, userId),
    ))
    .limit(1);
  return row ?? null;
}

function boundAccountName(row: { name: string | null; username: string | null }): string {
  const name = (row.name || "").replace(/\s+/g, " ").trim();
  if (name) return name;
  return (row.username || "").trim();
}

async function sendTelegramAlreadyLinked(chatId: number, accountName: string) {
  const name = escapeHtml(accountName);
  await callTelegram("sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text:
      `Bu raqam boshqa hisobga ulangan: <b>${name}</b>.\n` +
      `Shu sababli bu hisobga qayta ulanmaydi.\n\n` +
      `Eslatma va bron xabarlari o\u2018sha ulangan hisobga yuboriladi \u2014 o\u2018sha hisob nomi va paroli bilan kiring.`,
    reply_markup: {
      remove_keyboard: true,
      inline_keyboard: [[{ text: "Kirish", url: `${getAppUrl()}/login?stay=1` }]],
    },
  });
}

async function handleBotConnectStart(
  chatId: number,
  userId: string,
  from?: Record<string, unknown>,
) {
  const [user] = await db.select().from(usersTable).where(and(eq(usersTable.id, userId), isNull(usersTable.deletedAt))).limit(1);
  if (!user) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Hisob topilmadi. Ilovadan qayta ochib, yana Ulash tugmasini bosing.",
    });
    return;
  }

  pendingAuthLogins.delete(chatId);
  pendingNoPayloadLogins.delete(chatId);
  pendingPasswordResets.delete(chatId);
  pendingVerifications.delete(chatId);

  const already = await findOtherBarberByTelegram(chatId, user.id);
  if (already) {
    pendingBotConnect.delete(chatId);
    await sendTelegramAlreadyLinked(chatId, boundAccountName(already));
    return;
  }

  pendingBotConnect.set(chatId, user.id);

  const telegramUsername = typeof from?.username === "string" ? from.username : null;
  try {
    await db.update(usersTable).set({
      telegramId: String(chatId),
      ...(telegramUsername ? { telegramUsername } : {}),
      updatedAt: new Date(),
    }).where(eq(usersTable.id, user.id));
  } catch (err) {
    console.error("[TelegramBot] Could not save the connect chat:", err);
    pendingBotConnect.delete(chatId);
    const owner = await findOtherBarberByTelegram(chatId, user.id);
    if (owner) {
      await sendTelegramAlreadyLinked(chatId, boundAccountName(owner));
      return;
    }
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
    });
    return;
  }

  await sendBotConnectAsk(chatId, user.name);
}

async function finishBotConnect(
  chatId: number,
  userId: string,
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
) {
  let phones: { botPhone: string | null; publicPhone?: string } = { botPhone: null };
  if (phone) {
    try {
      phones = await planSharedBarberPhone(userId, phone);
    } catch (err) {
      if (!(err instanceof BotPhoneTakenError)) throw err;
    }
  }
  await db.update(usersTable).set({
    telegramVerified: true,
    telegramId: tgUserId || String(chatId),
    telegramUsername: tgUsername,
    ...phoneFields(phones),
    botNoticeCount: 0,
    botEntryButton: false,
    updatedAt: new Date(),
  }).where(eq(usersTable.id, userId));
  pendingBotConnect.delete(chatId);
  await sendBotConnectDone(chatId, userId);
}

async function waitingBotConnectId(chatId: number): Promise<string | null> {
  const remembered = pendingBotConnect.get(chatId);
  if (remembered) return remembered;
  const [row] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(and(
      eq(usersTable.telegramId, String(chatId)),
      isNull(usersTable.deletedAt),
    ))
    .limit(1);
  return row?.id ?? null;
}

async function sendContactRequest(chatId: number, userName: string) {
  const sent = await callTelegram("sendMessage", {
    chat_id: chatId,
    text:
      `Assalomu alaykum, ${userName}! \uD83D\uDC4B\n\n` +
      `Men sizning shaxsiy yordamchingizman.\n\n` +
      `Endi mijozlaringiz yozilsa sizga darhol xabar beraman.\n\n` +
      `\uD83D\uDCF2 Ilovadan to\u02BBliq foydalanish uchun raqamingizni tasdiqlang:`,
    reply_markup: {
      keyboard: [
        [{ text: "\uD83D\uDCF1 Raqamni yuborish", request_contact: true }],
      ],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  }) as { result?: { message_id?: number } } | null;
  rememberRegistrationPrompt(chatId, sent?.result?.message_id);
  return sent;
}

async function sendVerificationSuccess(chatId: number, userId: string, extraDeleteIds: number[] = []) {
  log("reg_verified", { chatId, userId });
  const confirmedText = "Raqamingiz tasdiqlandi! ✅\nHisobingizga kirish uchun pastdagi tugmani bosing.";
  const entryUrl = `${getAppUrl()}/dashboard?entry=${encodeURIComponent(signAppEntry(userId))}`;
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: confirmedText,
    reply_markup: {
      inline_keyboard: [[{ text: APP_ENTRY_BUTTON, url: entryUrl }]],
    },
  });
  const prompts = registrationPromptIds.get(chatId) ?? [];
  registrationPromptIds.delete(chatId);
  const greetingId = prompts[prompts.length - 1];
  const contactId = extraDeleteIds.find((id) => typeof id === "number" && id !== greetingId);
  if (contactId) {
    await callTelegram("deleteMessage", { chat_id: chatId, message_id: contactId });
  }
  if (greetingId) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    await callTelegram("deleteMessage", { chat_id: chatId, message_id: greetingId });
  }
}

function pauseForKeyboard(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 500));
}

async function sendNoticeWithEntry(options: {
  chatId: string;
  text: string;
  entry: BarberEntryKeyboard | null;
  inline: Record<string, unknown> | null;
}): Promise<{ ok?: boolean; result?: { message_id?: number } } | null> {
  const body = {
    chat_id: Number(options.chatId),
    text: options.text,
    parse_mode: "HTML" as const,
  };
  if (options.entry) {
    const sent = await callTelegram("sendMessage", {
      ...body,
      reply_markup: options.entry,
    }) as { ok?: boolean; result?: { message_id?: number } } | null;
    if (sent?.ok) {
      const messageId = sent.result?.message_id;
      if (options.inline && messageId) {
        await pauseForKeyboard();
        await callTelegram("editMessageText", {
          ...body,
          message_id: messageId,
          reply_markup: options.inline,
        });
      }
      return sent;
    }
  }
  if (options.inline) {
    const sent = await callTelegram("sendMessage", {
      ...body,
      reply_markup: options.inline,
    }) as { ok?: boolean; result?: { message_id?: number } } | null;
    if (sent?.ok) return sent;
  }
  return await callTelegram("sendMessage", body) as { ok?: boolean; result?: { message_id?: number } } | null;
}

async function sendAppEntryLink(chatId: number, from: Record<string, unknown> | undefined) {
  const telegramId = String(from?.id || chatId);
  const markup = await barberEntryMarkup(telegramId);
  if (!markup) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Avval telefon raqamingizni tasdiqlang.",
    });
    return;
  }
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: "Profilingiz pastdagi tugmada ochiladi.",
    reply_markup: markup,
  });
}

// ──────────────────────────────────────────────────────────────
// Message senders — Login/Auth flow
// ──────────────────────────────────────────────────────────────

async function sendAuthPhoneRequest(chatId: number, lang: string) {
  const isUz = lang !== "ru";
  const text = isUz
    ? "Assalomu alaykum! \uD83D\uDC4B\n\nSahifangizga kirish uchun raqamingizni tasdiqlang:"
    : "Здравствуйте! \uD83D\uDC4B\n\nПодтвердите ваш номер для входа в профиль:";
  const btnText = isUz ? "\uD83D\uDCF2 Raqamni yuborish" : "\uD83D\uDCF2 Отправить номер";

  return callTelegram("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: {
      keyboard: [[{ text: btnText, request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

async function sendLoginSuccess(
  chatId: number,
  _lang: string,
  code: string,
  _token: string,
  firstName: string,
) {
  const base = getAppUrl();
  const loginUrl = `${base}/login?tg_code=${code}`;
  const profileUrl = validateAppUrl(loginUrl) ? loginUrl : "";
  if (!profileUrl) {
    log("login_success", { chatId, error: "invalid_url" });
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Xatolik yuz berdi. Iltimos, ilovaga qo\u02BBlda kiring.",
      reply_markup: { remove_keyboard: true },
    });
    return;
  }

  log("login_success", { chatId, url: profileUrl });
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text:
      `Assalomu alaykum, <b>${firstName}</b>! \uD83D\uDC4B\n\n` +
      `Sahifangizga kirish tasdiqlandi! \u2705\n` +
      `Profilingizga o\u02BBtish uchun quyidagi tugmani bosing:`,
    parse_mode: "HTML",
    reply_markup: {
      remove_keyboard: true,
      inline_keyboard: [
        [{ text: "\uD83C\uDF10 Sahifaga qaytish", url: profileUrl }],
      ],
    },
  });
}

async function sendNotRegistered(chatId: number, lang: string) {
  const isUz = lang !== "ru";
  return callTelegram("sendMessage", {
    chat_id: chatId,
    text: isUz
      ? "Siz hali ro\u02BByxatdan o\u02BBtmagansiz.\n\nAvval ilovada ro\u02BByxatdan o\u02BBting."
      : "Вы ещё не зарегистрированы.\n\nСначала зарегистрируйтесь в приложении.",
    reply_markup: {
      remove_keyboard: true,
      inline_keyboard: [
        [{ text: isUz ? "\uD83C\uDF10 Ro\u02BByxatdan o\u02BBtish" : "\uD83C\uDF10 Зарегистрироваться", url: `${getAppUrl()}/register` }],
      ],
    },
  });
}

async function sendBarberMemberContactRequest(
  chatId: number,
  barberName: string,
  shopName: string,
) {
  return callTelegram("sendMessage", {
    chat_id: chatId,
    text: `👋 Salom, <b>${barberName}</b>!\n\nSiz <b>${shopName}</b> jamoasiga qo'shilyapsiz ✂️\n\n📲 Xabarlarni shu yerda olasiz:\n• Yangi bronlar\n• Bekor qilishlar\n• Eslatmalar\n\nXabarlarni olish uchun telefon raqamingizni tasdiqlang👇`,
    parse_mode: "HTML",
    reply_markup: {
      keyboard: [
        [{ text: "📱 Telefon raqamni yuborish", request_contact: true }],
      ],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

async function sendBarberMemberSuccess(chatId: number, userId: string, name: string, shopName: string) {
  const autoLoginUrl = `${getAppUrl()}/barber-setup/${userId}?auto=1&n=${encodeURIComponent(name)}&s=${encodeURIComponent(shopName)}`;
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: "✅ Muvaffaqiyatli ulandingiz!\n\nEndi barcha bronlar sizga shu yerga keladi 🔔",
    reply_markup: { remove_keyboard: true },
  });
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: "👇",
    reply_markup: {
      inline_keyboard: [
        [{ text: "Ilovaga qaytish", url: autoLoginUrl }],
      ],
    },
  });
}

// ──────────────────────────────────────────────────────────────
// Payload parsers
// ──────────────────────────────────────────────────────────────

function parseRegPayload(payload: string): { userId: string; lang: string } | null {
  const match = payload.match(
    /^reg_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_(uz|ru)$/i,
  );
  if (!match) return null;
  return { userId: match[1]!.toLowerCase(), lang: match[2]! };
}

function parseAuthPayload(payload: string): { code: string; lang: string } | null {
  // auth_{16-char hex code}_{lang}
  const match = payload.match(/^auth_([a-f0-9]{12,32})_(uz|ru)$/i);
  if (!match) return null;
  return { code: match[1]!, lang: match[2]! };
}

function parseBarberPayload(payload: string): { userId: string } | null {
  const match = payload.match(/^barber_([a-z0-9_-]+)$/i);
  if (!match) return null;
  return { userId: match[1]!.toLowerCase() };
}

function parseConnectPayload(payload: string): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload)) return null;
  return payload.toLowerCase();
}

function parseLoginPayload(payload: string): { token: string } | null {
  const match = payload.match(/^login_([a-zA-Z0-9_-]{8,128})$/);
  if (!match) return null;
  return { token: match[1]! };
}

// ──────────────────────────────────────────────────────────────
// Main update handler
// ──────────────────────────────────────────────────────────────

export async function handleTelegramUpdate(update: unknown) {
  const upd = update as Record<string, unknown>;

  // ── callback_query (inline button presses) ──────────────────
  const callbackQuery = upd.callback_query as Record<string, unknown> | undefined;
  if (callbackQuery) {
    await handleCallbackQuery(callbackQuery);
    return;
  }

  const message = upd.message as Record<string, unknown> | undefined;
  if (!message) return;

  const chatId = (message.chat as Record<string, unknown>).id as number;
  const text   = (message.text as string) || "";
  const from   = message.from as Record<string, unknown> | undefined;
  const resetPendingForLog = getPasswordReset(chatId);
  const hideText = !!resetPendingForLog && resetPendingForLog.step !== "phone";
  console.log(`[TelegramBot] Update from chatId=${chatId} text="${hideText ? "[hidden]" : text.slice(0, 80)}"`);

  // ── /start ──────────────────────────────────────────────────
  if (text.startsWith("/start")) {
    const payload = text
      .replace(/^\/start(?:@[\w]+)?\s*/i, "")
      .trim()
      .split("@")[0]
      .trim();

    // Only the client link keeps a phone request open; any other start replaces it.
    if (!/^client_/i.test(payload)) pendingClientInvites.delete(chatId);

    if (payload.toLowerCase() === "reset_password") {
      await handlePasswordResetStart(chatId);
      return;
    }
    const regParsed = parseRegPayload(payload);
    if (regParsed) {
      rememberRegistrationPrompt(chatId, message.message_id as number | undefined);
      await handleRegStart(chatId, regParsed.userId, regParsed.lang, from);
      return;
    }

    // Login/auth deep-link
    const authParsed = parseAuthPayload(payload);
    if (authParsed) {
      await handleAuthStart(chatId, authParsed.code, authParsed.lang, from);
      return;
    }

    // Secure login deep-link
    const loginParsed = parseLoginPayload(payload);
    if (loginParsed) {
      await handleLoginStart(chatId, loginParsed.token, from);
      return;
    }

    // Barber member invite deep-link
    const barberParsed = parseBarberPayload(payload);
    if (barberParsed) {
      await handleBarberStart(chatId, barberParsed.userId);
      return;
    }

    // Client asked to replace their phone with the Telegram-linked number.
    // Checked before booking so a half-finished bron does not take the contact.
    if (payload === "update_phone" || payload.startsWith("update_phone_")) {
      const slug = payload.startsWith("update_phone_")
        ? payload.slice("update_phone_".length)
        : "";
      await handlePhoneUpdateStart(chatId, from, slug);
      return;
    }

    const clientInvite = payload.match(/^client_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (clientInvite) {
      await handleClientInviteStart(chatId, clientInvite[1]!.toLowerCase(), from);
      return;
    }

    // Customer booking deep-link
    const bookingParsed = parseBookingPayload(payload);
    if (bookingParsed) {
      await handleBookingStart(chatId, bookingParsed, from, message.message_id as number | undefined);
      return;
    }

    const connectId = parseConnectPayload(payload);
    if (connectId) {
      await handleBotConnectStart(chatId, connectId, from);
      return;
    }

    // No-payload /start: check if barber is already linked by Telegram ID
    await handleNoPayloadStart(chatId, from);
    return;
  }

  // Preview the client reminder texts in this chat. Does not touch real bookings.
  const command = text.trim().split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";
  if (command === "/eslatma") {
    await sendReminderPreview(chatId);
    return;
  }

  if (text.trim() === APP_ENTRY_BUTTON) {
    await sendAppEntryLink(chatId, from);
    return;
  }

  if (menuKind(text)) {
    await handleClientMenu(chatId, text);
    return;
  }

  // ── Contact shared ──────────────────────────────────────────
  if (message.contact) {
    const contact  = message.contact as Record<string, unknown>;
    const phone    = (contact.phone_number as string) || null;
    const tgUserId = String((contact.user_id as number) || chatId);
    const tgUsername = (from?.username as string) || null;
    const contactName = [contact.first_name, contact.last_name]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ")
      .trim();

    // The number must belong to the person sending it. A contact card of somebody else
    // would otherwise let a stranger sign in as that barber or claim their number.
    const contactOwnerId = contact.user_id != null ? String(contact.user_id) : "";
    const contactSenderId = from?.id != null ? String(from.id) : String(chatId);
    if (!contactOwnerId || contactOwnerId !== contactSenderId) {
      console.warn(`[TelegramBot] Contact rejected: not the sender's own number (chatId=${chatId})`);
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "Iltimos, o\u02BBzingizning telefon raqamingizni yuboring.",
      });
      return;
    }

    const resetPending = getPasswordReset(chatId);
    if (resetPending && resetPending.step === "phone") {
      const contactUserId = contact.user_id as number | undefined;
      if (contactUserId && from?.id && Number(contactUserId) !== Number(from.id)) {
        await callTelegram("sendMessage", {
          chat_id: chatId,
          text: "Iltimos, o\u02BBzingizning telefon raqamingizni yuboring.",
        });
        return;
      }
      await handlePasswordResetContact(chatId, phone);
      return;
    }

    const resetTyping = getPasswordReset(chatId);
    if (resetTyping && !pendingVerifications.has(chatId)) {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "Iltimos, yangi parolni yozib yuboring.",
      });
      return;
    }

    const connectUserId = await waitingBotConnectId(chatId);
    if (connectUserId) {
      try {
        await finishBotConnect(chatId, connectUserId, phone, tgUserId, tgUsername);
      } catch (err) {
        console.error("[TelegramBot] Bot connect failed:", err);
        await callTelegram("sendMessage", {
          chat_id: chatId,
          text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
        });
      }
      return;
    }

    // Phone refresh must win over a pending booking, otherwise the contact
    // confirms a bron instead of updating the saved number.
    const senderId = String((from?.id as number | undefined) || chatId);
    const phoneIntent = await getPhoneUpdateIntent(senderId);
    if (phoneIntent) {
      const contactUserId = contact.user_id != null ? String(contact.user_id) : "";
      if (!contactUserId || (from?.id != null && contactUserId !== String(from.id))) {
        log("phone_update_rejected", { chatId, telegramUserId: senderId });
        await callTelegram("sendMessage", {
          chat_id: chatId,
          text: "Iltimos, o\u02BBzingizning telefon raqamingizni yuboring.",
        });
        return;
      }
      await completePhoneUpdate(chatId, senderId, phone, phoneIntent.barberSlug, from);
      return;
    }

    // A client who came from the QR / invite link and tapped the phone button.
    if (pendingClientInvites.has(chatId)) {
      await handleClientInviteContact(chatId, phone, tgUserId, tgUsername, contactName, from);
      return;
    }

    // Check if this is a booking phone verification flow (MUST come first).
    // Primary: in-memory map. Fallback: DB lookup by clientTelegramId (handles
    // server restarts that clear the in-memory map).
    if (pendingBookingVerifications.has(chatId)) {
      await handleBookingContact(chatId, phone, tgUserId, tgUsername, from, message.message_id as number | undefined);
      return;
    }
    try {
      const now = new Date();
      const [recovered] = await db
        .select()
        .from(bookingSessionsTable)
        .where(
          and(
            eq(bookingSessionsTable.clientTelegramId, String(chatId)),
            eq(bookingSessionsTable.status, "pending"),
          ),
        )
        .orderBy(desc(bookingSessionsTable.expiresAt))
        .limit(1);
      if (recovered && recovered.expiresAt > now) {
        log("booking_contact_recovered", { chatId, sessionId: recovered.sessionId });
        pendingBookingVerifications.set(chatId, recovered.sessionId);
        await handleBookingContact(chatId, phone, tgUserId, tgUsername, from, message.message_id as number | undefined);
        return;
      }
    } catch {
      // Recovery lookup failed — fall through to other handlers
    }

    // Check if this is a login flow (auth pending)
    const authPending = pendingAuthLogins.get(chatId);
    if (authPending && authPending.step === "phone") {
      await handleAuthPhoneContact(chatId, authPending, phone, tgUserId, tgUsername);
      return;
    }

    // Check if this is a barber member invite flow
    if (pendingBarberVerifications.has(chatId)) {
      await handleBarberContact(chatId, phone, tgUserId, tgUsername);
      return;
    }

    // Check if this is a no-payload fallback flow (phone-based identification)
    if (pendingNoPayloadLogins.has(chatId)) {
      await handleNoPayloadContact(chatId, phone, tgUserId, tgUsername, message.message_id as number | undefined);
      return;
    }

    // Otherwise it's the registration verification flow
    await handleRegContact(chatId, phone, tgUserId, tgUsername, message.message_id as number | undefined);
    return;
  }

  // ── Unexpected text during pending states ────────────────────
  // Telegram always shows a text input alongside the keyboard — users may
  // accidentally type instead of pressing the contact button. Re-prompt them.
  if (text && !text.startsWith("/")) {
    const resetText = getPasswordReset(chatId);
    if (resetText) {
      await handlePasswordResetText(chatId, resetText, text);
      return;
    }
    const authPendingText = pendingAuthLogins.get(chatId);
    if (authPendingText && authPendingText.step === "phone") {
      await sendAuthPhoneRequest(chatId, authPendingText.lang);
      return;
    }
    if (pendingClientInvites.has(chatId)) {
      const clientId = pendingClientInvites.get(chatId)!;
      const [card] = await db
        .select({ barberId: clientsTable.barberId })
        .from(clientsTable)
        .where(eq(clientsTable.id, clientId))
        .limit(1);
      const [barber] = card
        ? await db.select({ name: usersTable.name, brandName: usersTable.brandName }).from(usersTable).where(eq(usersTable.id, card.barberId)).limit(1)
        : [];
      await sendClientInviteAsk(chatId, barberDisplayName(barber));
      return;
    }
    if (pendingBotConnect.has(chatId)) {
      const userId = pendingBotConnect.get(chatId)!;
      const [user] = await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
      await sendBotConnectAsk(chatId, user?.name);
      return;
    }
    if (pendingVerifications.has(chatId)) {
      const userId = pendingVerifications.get(chatId)!;
      const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
      const pending = user ? null : await getLivePendingRegistration(userId);
      const name = user?.name || pending?.name || "Barber";
      await sendContactRequest(chatId, name);
      return;
    }
    if (pendingNoPayloadLogins.has(chatId)) {
      await sendContactRequest(chatId, "Barber");
      return;
    }
    const phoneWait = await getPhoneUpdateIntent(String((from?.id as number | undefined) || chatId));
    if (phoneWait) {
      await sendPhoneUpdatePrompt(chatId, (from?.first_name as string) || "");
      return;
    }
  }
}

// ──────────────────────────────────────────────────────────────
// Sub-handlers
// ──────────────────────────────────────────────────────────────

function escHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function plusPhone(raw: string | null | undefined): string {
  const standard = normalizePhone(raw);
  if (standard) return standard;
  const digits = (raw || "").replace(/\D/g, "");
  return digits ? `+${digits}` : "";
}

function safeBarberSlug(raw: string): string | null {
  const slug = raw.trim();
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(slug)) return null;
  return slug;
}

async function rememberPhoneUpdateIntent(telegramId: string, slug: string | null) {
  pendingPhoneUpdates.set(telegramId, { slug, at: Date.now() });
  const now = new Date();
  try {
    const [existing] = await db
      .select()
      .from(phoneUpdateIntentsTable)
      .where(eq(phoneUpdateIntentsTable.telegramId, telegramId))
      .limit(1);
    if (existing) {
      await db.update(phoneUpdateIntentsTable).set({
        barberSlug: slug,
        pending: true,
        createdAt: now,
        updatedAt: now,
      }).where(eq(phoneUpdateIntentsTable.telegramId, telegramId));
    } else {
      await db.insert(phoneUpdateIntentsTable).values({
        telegramId,
        barberSlug: slug,
        pending: true,
        createdAt: now,
        updatedAt: now,
      });
    }
  } catch (err) {
    console.warn("[Bot] phone update intent not saved:", (err as Error).message);
  }
}

async function getPhoneUpdateIntent(telegramId: string): Promise<{ barberSlug: string | null } | null> {
  const mem = pendingPhoneUpdates.get(telegramId);
  if (mem && Date.now() - mem.at < PHONE_UPDATE_TTL_MS) {
    return { barberSlug: mem.slug };
  }
  if (mem) pendingPhoneUpdates.delete(telegramId);
  try {
    const [row] = await db
      .select()
      .from(phoneUpdateIntentsTable)
      .where(eq(phoneUpdateIntentsTable.telegramId, telegramId))
      .limit(1);
    if (!row?.pending) return null;
    const started = new Date(row.createdAt).getTime();
    if (!Number.isFinite(started) || Date.now() - started > PHONE_UPDATE_TTL_MS) return null;
    pendingPhoneUpdates.set(telegramId, { slug: row.barberSlug, at: started });
    return { barberSlug: row.barberSlug };
  } catch {
    return null;
  }
}

async function sendPhoneUpdatePrompt(chatId: number, _firstName: string) {
  await callTelegram("sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text: "Salom! Telefon raqamingizni yangilash uchun pastdagi tugmani bosib yangi raqamingizni yuboring:",
    reply_markup: {
      keyboard: [[{ text: "📞 Yangi raqamni yuborish", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

async function handlePhoneUpdateStart(
  chatId: number,
  from: Record<string, unknown> | undefined,
  rawSlug: string,
) {
  const telegramId = String((from?.id as number | undefined) || chatId);
  const slug = safeBarberSlug(rawSlug);
  await rememberPhoneUpdateIntent(telegramId, slug);
  log("phone_update_start", { chatId, telegramUserId: telegramId });
  await sendPhoneUpdatePrompt(chatId, (from?.first_name as string) || "");
}

async function completePhoneUpdate(
  chatId: number,
  telegramId: string,
  rawPhone: string | null,
  barberSlug: string | null,
  from: Record<string, unknown> | undefined,
) {
  const phone = plusPhone(rawPhone);
  if (!phone) {
    await sendPhoneUpdatePrompt(chatId, (from?.first_name as string) || "");
    return;
  }

  const now = new Date();
  let unchanged = false;
  try {
    const [current] = await db
      .select({ phone: clientsTable.phone })
      .from(clientsTable)
      .where(eq(clientsTable.telegramId, telegramId))
      .limit(1);
    unchanged = !!phoneKey(current?.phone) && phoneKey(current?.phone) === phoneKey(phone);
    if (!unchanged) {
      await db.update(clientsTable).set({
        phone,
        updatedAt: now,
      }).where(eq(clientsTable.telegramId, telegramId));

      const slug = barberSlug ? safeBarberSlug(barberSlug) : null;
      if (slug) {
        const [barber] = await db
          .select({ id: usersTable.id })
          .from(usersTable)
          .where(eq(usersTable.username, slug))
          .limit(1);
        if (barber) {
          const [existing] = await db
            .select({ id: clientsTable.id })
            .from(clientsTable)
            .where(and(eq(clientsTable.barberId, barber.id), eq(clientsTable.telegramId, telegramId)))
            .limit(1);
          if (!existing) {
            const name = ((from?.first_name as string) || "").trim() || "Mijoz";
            await db.insert(clientsTable).values({
              barberId: barber.id,
              name,
              phone,
              telegramId,
              status: "new",
            });
          }
        }
      }
    }

    await db.update(phoneUpdateIntentsTable).set({
      phone,
      pending: false,
      updatedAt: now,
    }).where(eq(phoneUpdateIntentsTable.telegramId, telegramId));
  } catch (err) {
    console.error("[Bot] phone update failed:", err);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Raqamni saqlab bo'lmadi. Iltimos, qayta urinib ko'ring.",
      reply_markup: { remove_keyboard: true },
    });
    return;
  }

  pendingPhoneUpdates.delete(telegramId);
  log("phone_update_done", { chatId, telegramUserId: telegramId });
  const backUrl = rebookUrl(barberSlug);
  await callTelegram("sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text: unchanged
      ? "ℹ️ Ushbu raqam allaqachon amaldagi raqamingiz sifatida tasdiqlangan. Bron qilishni davom ettirishingiz mumkin."
      : "✅ Telefon raqamingiz muvaffaqiyatli yangilandi!",
    reply_markup: {
      inline_keyboard: [[
        { text: "🔙 Bron sahifasiga qaytish", url: backUrl },
      ]],
    },
  });
}

async function handleNoPayloadStart(
  chatId: number,
  from: Record<string, unknown> | undefined,
) {
  const firstName = (from?.first_name as string) || "Barber";
  log("reg_start", { chatId, telegramUserId: String(from?.id || chatId) });

  // If an active login (auth_) flow is in progress, re-send the phone request.
  const authPending = pendingAuthLogins.get(chatId);
  if (authPending) {
    await sendAuthPhoneRequest(chatId, authPending.lang);
    return;
  }

  // Ask for phone — handleNoPayloadContact will route to login or registration.
  pendingNoPayloadLogins.set(chatId, new Date());
  await sendContactRequest(chatId, firstName);
}

async function handleRegStart(chatId: number, userId: string, _lang: string, from?: Record<string, unknown>) {
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const pending = user ? null : await getLivePendingRegistration(userId);
  if (!user && !pending) {
    console.warn(`[TelegramBot] Reg: user not found userId=${userId}, falling back to no-payload flow`);
    await handleNoPayloadStart(chatId, from);
    return;
  }

  // Clear any stale state so phone share routes to reg flow.
  // A half-finished password change must not swallow this signup's contact.
  pendingAuthLogins.delete(chatId);
  pendingNoPayloadLogins.delete(chatId);
  pendingPasswordResets.delete(chatId);

  pendingVerifications.set(chatId, userId);
  if (pending) {
    // Keep the link between this chat and its signup in the database too.
    await bindPendingToChat(userId, chatId).catch((err) =>
      console.error("[TelegramBot] Could not remember the signup chat:", err),
    );
  }
  console.log(`[TelegramBot] Reg: pending chatId=${chatId} → userId=${userId}`);
  await sendContactRequest(chatId, user?.name || pending!.name);
}

async function handleBarberStart(chatId: number, userId: string) {
  let user: typeof usersTable.$inferSelect | undefined;
  try {
    [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  } catch {
    console.warn(`[TelegramBot] Barber: DB lookup failed (non-UUID token?) userId=${userId}, sending fallback`);
  }
  if (!user) {
    console.warn(`[TelegramBot] Barber: user not found userId=${userId}, sending fallback onboarding`);
    const nameSlug = userId.split("_")[0] || "barber";
    const fallbackName = nameSlug.charAt(0).toUpperCase() + nameSlug.slice(1);
    pendingBarberVerifications.set(chatId, { userId, name: fallbackName, shopName: "Barbershop" });
    await sendBarberMemberContactRequest(chatId, fallbackName, "Barbershop");
    return;
  }

  if (user.telegramVerified) {
    const profileUrl = await buildLoginUrl(user.id);
    log("barber_invite_start", { chatId, userId, url: profileUrl || "invalid" });
    if (profileUrl) {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "\u2705 Siz allaqachon ulanganmiz!\n\nEndi barcha bronlar sizga shu yerga keladi \uD83D\uDD14",
        reply_markup: {
          inline_keyboard: [[{ text: "Ilovaga qaytish", url: profileUrl }]],
        },
      });
    } else {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "\u2705 Siz allaqachon ulanganmiz! Iltimos, ilovaga qo\u02BBlda kiring.",
      });
    }
    return;
  }

  const shopName = user.brandName || "Barbershop";
  pendingBarberVerifications.set(chatId, { userId, name: user.name, shopName });
  console.log(`[TelegramBot] Barber invite: pending chatId=${chatId} → userId=${userId}`);
  await sendBarberMemberContactRequest(chatId, user.name, shopName);
}

async function handleBarberContact(
  chatId: number,
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
) {
  const pending = pendingBarberVerifications.get(chatId);
  if (!pending) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Tasdiqlash sessiyasi topilmadi. Iltimos, ilovadan qayta harakat qiling.",
    });
    return;
  }

  const { userId, name, shopName } = pending;
  console.log(`[TelegramBot] Barber contact: chatId=${chatId} userId=${userId} phone=${phone}`);

  let phones: { botPhone: string | null; publicPhone?: string } = { botPhone: null };
  if (phone) {
    try {
      phones = await planSharedBarberPhone(userId, phone);
    } catch (err) {
      if (err instanceof BotPhoneTakenError) {
        pendingBarberVerifications.delete(chatId);
        const existing = await findUserByPhone(phone);
        if (existing && existing.id !== userId) {
          await sendPhoneAlreadyRegistered(chatId, existing, phone);
          return;
        }
        await callTelegram("sendMessage", {
          chat_id: chatId,
          text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
        });
        return;
      }
      throw err;
    }
  }

  try {
    await db.update(usersTable).set({
      telegramVerified: true,
      telegramId: tgUserId,
      telegramUsername: tgUsername,
      ...phoneFields(phones),
      updatedAt: new Date(),
    }).where(eq(usersTable.id, userId));
    console.log(`[TelegramBot] Barber invite verified: userId=${userId} ✅`);
  } catch (err) {
    console.warn(`[TelegramBot] Barber DB update skipped (non-UUID userId): userId=${userId}`, (err as Error).message);
  }

  pendingBarberVerifications.delete(chatId);
  await sendBarberMemberSuccess(chatId, userId, name, shopName);
}

async function handleLoginStart(
  chatId: number,
  token: string,
  from: Record<string, unknown> | undefined,
) {
  const firstName = (from?.first_name as string) || "Foydalanuvchi";
  log("login_start", { chatId, telegramUserId: String(from?.id || chatId) });

  const userId = consumeLoginToken(token);
  if (!userId) {
    log("login_token_expired", { chatId });
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Xatolik yuz berdi. Iltimos, ilovaga qo\u02BBlda kiring.",
    });
    return;
  }

  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Foydalanuvchi topilmadi. Iltimos, qayta urinib ko\u02BBring.",
    });
    return;
  }

  const profileUrl = await buildLoginUrl(user.id);

  if (!profileUrl) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Xatolik yuz berdi. Iltimos, ilovaga qo\u02BBlda kiring.",
    });
    log("login_success", { chatId, userId, error: "invalid_url" });
    return;
  }

  log("login_success", { chatId, userId, url: profileUrl });
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: `Assalomu alaykum, <b>${firstName}</b>! \uD83D\uDC4B\n\nSahifangizga kirish tasdiqlandi! \u2705\nProfilingizga o\u02BBtish uchun quyidagi tugmani bosing:`,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [{ text: "\uD83C\uDF10 Sahifaga qaytish", url: profileUrl }],
      ],
    },
  });
}

async function handleAuthStart(chatId: number, code: string, lang: string, _from?: Record<string, unknown>) {
  console.log(`[TelegramBot] Auth start: chatId=${chatId} code=${code} lang=${lang}`);
  // Always verify by phone — skipping telegramId fast-path so every login is phone-confirmed
  pendingAuthLogins.delete(chatId); // clear any stale pending state
  pendingAuthLogins.set(chatId, { code, lang, step: "phone" });
  await sendAuthPhoneRequest(chatId, lang);
}

async function handleBarberCancelButtons(
  query: Record<string, unknown>,
  data: string,
  chatId: number,
) {
  const message = query.message as Record<string, unknown> | undefined;
  const messageId = message?.message_id;
  const messageChat = (message?.chat as { id?: number } | undefined)?.id;
  if (typeof messageId !== "number" || typeof messageChat !== "number") return;

  const bookingId = data.startsWith("bcyes_")
    ? data.slice("bcyes_".length)
    : data.startsWith("bcno_")
      ? data.slice("bcno_".length)
      : data.slice("bcan_".length);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookingId)) return;

  const [booking] = await db
    .select({ barberId: bookingsTable.barberId })
    .from(bookingsTable)
    .where(eq(bookingsTable.id, bookingId))
    .limit(1);
  if (data.startsWith("bcyes_")) {
    if (!booking) {
      await callTelegram("sendMessage", { chat_id: chatId, text: "Bu bron allaqachon bekor qilingan." });
      return;
    }
    const [barber] = await db
      .select({ telegramId: usersTable.telegramId })
      .from(usersTable)
      .where(eq(usersTable.id, booking.barberId))
      .limit(1);
    if (!barber?.telegramId || String(barber.telegramId) !== String(chatId)) return;
    await notifyClientOfBarberChange(bookingId, { kind: "cancelled" }).catch((err) =>
      console.warn("[Bot] client cancel notice failed:", (err as Error).message));
    await eraseBookingAndFreeSlot(bookingId);
    await callTelegram("editMessageReplyMarkup", {
      chat_id: messageChat,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
    await callTelegram("sendMessage", { chat_id: chatId, text: BARBER_SELF_CANCEL_TEXT });
    return;
  }

  if (!booking) return;
  const [barber] = await db
    .select({ telegramId: usersTable.telegramId })
    .from(usersTable)
    .where(eq(usersTable.id, booking.barberId))
    .limit(1);
  if (!barber?.telegramId || String(barber.telegramId) !== String(chatId)) return;

  await callTelegram("editMessageReplyMarkup", {
    chat_id: messageChat,
    message_id: messageId,
    reply_markup: data.startsWith("bcno_")
      ? barberCancelKeyboard(bookingId)
      : barberCancelConfirmKeyboard(bookingId),
  });
}

async function handleCallbackQuery(callbackQuery: Record<string, unknown>) {
  const callbackData = (callbackQuery.data as string) || "";
  const from         = callbackQuery.from as Record<string, unknown>;
  const callbackId   = callbackQuery.id as string;
  const chatId       = from.id as number;

  // Always answer the callback to remove the loading spinner
  await callTelegram("answerCallbackQuery", { callback_query_id: callbackId });

  if (callbackData === "client_reminder_preview_confirm") {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "\u2728 <b>Ajoyib! Navbatingiz tasdiqlandi.</b>\n\nSizni belgilangan vaqtda kutapmiz.\nIltimos belgilangan vaqtdan 5 daqiqa oldin keling!\n\nBu sinov edi. Haqiqiy bron o\u02BBzgarmadi.",
      parse_mode: "HTML",
    });
    return;
  }

  if (callbackData === "client_reminder_preview_cancel" || callbackData === "client_reminder_preview_cancel_yes") {
    const [previewBarber] = await db
      .select({ username: usersTable.username })
      .from(usersTable)
      .where(eq(usersTable.telegramId, String(chatId)))
      .limit(1);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text:
        "\uD83D\uDDD1 <b>Navbatingiz bekor qilindi.</b>\n\n" +
        "Boshqa qulay vaqtda ko\u02BBrishguncha! Qayta bron qilish uchun quyidagi tugmani bosing \uD83D\uDC47\n\n" +
        "Bu sinov edi. Haqiqiy bron o\u02BBzgarmadi.",
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: "\uD83D\uDCF1 Qayta bron qilish", url: rebookUrl(previewBarber?.username) }]],
      },
    });
    return;
  }

  const clientAction = isClientCallback(callbackData);
  if (clientAction) {
    const message = callbackQuery.message as Record<string, unknown> | undefined;
    const messageId = typeof message?.message_id === "number" ? message.message_id : undefined;
    const bookingId = callbackBookingId(callbackData);
    if (clientAction === "confirm") await handleClientConfirm(bookingId, chatId, messageId);
    else if (clientAction === "cancel_yes") await handleClientCancelYes(bookingId, chatId, messageId);
    else if (clientAction === "cancel_no") await handleClientCancelNo(chatId, messageId, await clientChatLang(chatId));
    else await handleClientCancel(bookingId, chatId, messageId);
    return;
  }

  if (callbackData.startsWith("book_confirm_")) {
    const sessionId = callbackData.slice("book_confirm_".length);
    const firstName  = (from.first_name as string) || "Mijoz";
    const tgUserId   = String(from.id);
    const tgUsername = (from.username as string) || null;
    log("booking_confirmed", { chatId, telegramUserId: tgUserId, sessionId });
    await confirmBookingSession(chatId, sessionId, tgUserId, firstName, tgUsername);
    return;
  }

  // ── Barber: cancel booking (first click — show confirmation) ────────────
  if (callbackData.startsWith("bcno_") || callbackData.startsWith("bcyes_") || callbackData.startsWith("bcan_")) {
    await handleBarberCancelButtons(callbackQuery, callbackData, chatId);
    return;
  }

  if (callbackData.startsWith("cancel_booking_")) {
    const sessionId = callbackData.slice("cancel_booking_".length);
    log("cancel_confirm_prompt", { chatId, sessionId, telegramUserId: String(from.id) });
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Bronni bekor qilasizmi?",
      reply_markup: {
        inline_keyboard: [[
          { text: "\u2705 Bekor qilish", callback_data: `confirm_cancel_${sessionId}` },
          { text: "\u21A9\uFE0F Orqaga",  callback_data: `abort_cancel_${sessionId}` },
        ]],
      },
    });
    return;
  }

  // ── Barber: confirmed cancel ─────────────────────────────────────────────
  if (callbackData.startsWith("confirm_cancel_")) {
    const sessionId = callbackData.slice("confirm_cancel_".length);
    await handleConfirmCancel(chatId, sessionId);
    return;
  }

  // ── Barber: aborted cancel ───────────────────────────────────────────────
  if (callbackData.startsWith("abort_cancel_")) {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Bekor qilish to\u02BBxtatildi." });
    return;
  }

  // ── Customer: cancel booking request (1-hour guardrail) ─────────────────
  if (callbackData.startsWith("customer_cancel_")) {
    const sessionId = callbackData.slice("customer_cancel_".length);

    const [session] = await db
      .select()
      .from(bookingSessionsTable)
      .where(eq(bookingSessionsTable.sessionId, sessionId))
      .limit(1);

    if (!session || session.status !== "confirmed") {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: session?.status === "cancelled"
          ? "Bu bron allaqachon bekor qilingan."
          : "Bron topilmadi yoki muddati tugagan.",
      });
      return;
    }

    let cancelData: BookingData;
    try { cancelData = JSON.parse(session.bookingData) as BookingData; } catch {
      await callTelegram("sendMessage", { chat_id: chatId, text: "Xatolik yuz berdi." });
      return;
    }

    // 1-hour guardrail
    const appointmentDt = parseBookingDateTimeInBot(cancelData);
    if (appointmentDt) {
      const diffMinutes = (appointmentDt.getTime() - Date.now()) / 60000;
      if (diffMinutes < 60) {
        const [barberForCancel] = await db
          .select({ phone: usersTable.phone })
          .from(usersTable)
          .where(eq(usersTable.id, session.barberId))
          .limit(1);
        const phoneLine = barberForCancel?.phone
          ? `\n\n\uD83D\uDCDE <b>${barberForCancel.phone}</b>`
          : "";
        await callTelegram("sendMessage", {
          chat_id: chatId,
          text: `\u23F0 Kechirasiz, bron vaqtiga <b>1 soatdan kam</b> vaqt qoldi.\n\nBekor qilish uchun sartosh bilan to\u02BBg\u02BBridan-to\u02BBg\u02BBri bog\u02BBlaning.${phoneLine}`,
          parse_mode: "HTML",
        });
        return;
      }
    }

    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Haqiqatan ham bekor qilmoqchimisiz? \uD83E\uDD14",
      reply_markup: {
        inline_keyboard: [[
          { text: "Ha \u2705", callback_data: `confirm_customer_cancel_${sessionId}` },
          { text: "Yo\u02BBq \uD83D\uDFE2", callback_data: `abort_customer_cancel_${sessionId}` },
        ]],
      },
    });
    return;
  }

  // ── Customer: confirmed cancel ──────────────────────────────────────────
  if (callbackData.startsWith("confirm_customer_cancel_")) {
    const sessionId = callbackData.slice("confirm_customer_cancel_".length);
    await handleCustomerConfirmCancel(chatId, sessionId);
    return;
  }

  // ── Customer: aborted cancel ────────────────────────────────────────────
  if (callbackData.startsWith("abort_customer_cancel_")) {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Bekor qilish to\u02BBxtatildi. Navbatingiz saqlanib qoldi \u2705" });
    return;
  }

  // ── Client reminder: confirmed attendance ───────────────────────────────
  if (callbackData.startsWith("client_reminder_confirm_")) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Ajoyib! Sizni kutamiz \u2702\uFE0F Vaqtida keling \uD83D\uDE0A",
    });
    return;
  }

  // ── Client reminder: cancel from 24h reminder button ────────────────────
  if (callbackData.startsWith("client_reminder_cancel_")) {
    const sessionId = callbackData.slice("client_reminder_cancel_".length);
    // Re-use customer cancel flow (includes 1-hour guardrail)
    // Synthesize as if they tapped customer_cancel
    const [session] = await db
      .select()
      .from(bookingSessionsTable)
      .where(eq(bookingSessionsTable.sessionId, sessionId))
      .limit(1);
    if (!session || session.status !== "confirmed") {
      await callTelegram("sendMessage", { chat_id: chatId, text: "Bron topilmadi yoki allaqachon bekor qilingan." });
      return;
    }
    let reminderCancelData: BookingData;
    try { reminderCancelData = JSON.parse(session.bookingData) as BookingData; } catch {
      await callTelegram("sendMessage", { chat_id: chatId, text: "Xatolik yuz berdi." });
      return;
    }
    const apptDt = parseBookingDateTimeInBot(reminderCancelData);
    if (apptDt && (apptDt.getTime() - Date.now()) / 60000 < 60) {
      const [b] = await db.select({ phone: usersTable.phone }).from(usersTable).where(eq(usersTable.id, session.barberId)).limit(1);
      const ph = b?.phone ? `\n\n\uD83D\uDCDE <b>${b.phone}</b>` : "";
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: `\u23F0 Kechirasiz, bron vaqtiga <b>1 soatdan kam</b> vaqt qoldi. Bekor qilish uchun sartosh bilan bog\u02BBlaning.${ph}`,
        parse_mode: "HTML",
      });
      return;
    }
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Haqiqatan ham bekor qilmoqchimisiz? \uD83E\uDD14",
      reply_markup: {
        inline_keyboard: [[
          { text: "Ha \u2705", callback_data: `confirm_customer_cancel_${sessionId}` },
          { text: "Yo\u02BBq \uD83D\uDFE2", callback_data: `abort_customer_cancel_${sessionId}` },
        ]],
      },
    });
    return;
  }
}

async function handleAuthPhoneContact(
  chatId: number,
  pending: { code: string; lang: string; step: AuthStep },
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
) {
  if (!phone) {
    console.warn(`[TelegramBot] Auth phone: no phone for chatId=${chatId}`);
    return;
  }

  // Normalise phone for matching (strip leading + or spaces)
  const normPhone = phone.replace(/\s+/g, "").replace(/^\+/, "");

  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.phone, phone))
    .limit(1)
    .catch(() => [] as typeof usersTable.$inferSelect[]);

  // Also try without leading +
  const [userAlt] = !user
    ? await db.select().from(usersTable).where(eq(usersTable.phone, `+${normPhone}`)).limit(1)
    : [];

  const foundUser = user || userAlt;

  if (!foundUser) {
    console.warn(`[TelegramBot] Auth phone: no user for phone=${phone}`);
    pendingAuthLogins.delete(chatId);
    await sendNotRegistered(chatId, pending.lang);
    return;
  }

  // Update telegramId so future logins by Telegram ID work
  await db.update(usersTable).set({
    telegramId: tgUserId,
    telegramUsername: tgUsername,
    phone,
    updatedAt: new Date(),
  }).where(eq(usersTable.id, foundUser.id));

  await clearSignedOut(foundUser.id);
  const token = generateToken(foundUser.id, 7 * 24 * 60 * 60, foundUser.sessionEpoch ?? 0);
  pendingLoginResults.set(pending.code, {
    token,
    userId: foundUser.id,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });
  pendingAuthLogins.delete(chatId);

  console.log(`[TelegramBot] Auth by phone: userId=${foundUser.id} code=${pending.code}`);
  const isUz = pending.lang !== "ru";
  const loginUrl = `${getAppUrl()}/login?tg_code=${pending.code}`;
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: isUz
      ? "Sahifangiz topildi \u2705\n\nProfilingizga o\u02BBtish uchun quyidagi tugmani bosing:"
      : "Ваш профиль найден \u2705\n\nНажмите кнопку ниже, чтобы перейти в профиль:",
    reply_markup: {
      remove_keyboard: true,
      inline_keyboard: [
        [{ text: isUz ? "\uD83C\uDF10 Sahifaga qaytish" : "\uD83C\uDF10 Перейти в профиль", url: loginUrl }],
      ],
    },
  });
}

async function handleRegContact(
  chatId: number,
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
  contactMessageId?: number,
) {
  const userId = pendingVerifications.get(chatId);
  if (!userId) {
    // Map cleared (server restart) — fall back to phone-based identification
    await handleNoPayloadContact(chatId, phone, tgUserId, tgUsername, contactMessageId);
    return;
  }

  console.log(`[TelegramBot] Reg contact: chatId=${chatId} userId=${userId} phone=${phone}`);

  let phones: { botPhone: string | null; publicPhone?: string } = { botPhone: null };
  if (phone) {
    try {
      phones = await planSharedBarberPhone(userId, phone);
    } catch (err) {
      if (err instanceof BotPhoneTakenError) {
        const existing = await findUserByPhone(phone);
        if (existing && existing.id !== userId) {
          await sendPhoneAlreadyRegistered(chatId, existing, phone);
          return;
        }
        await callTelegram("sendMessage", {
          chat_id: chatId,
          text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
        });
        return;
      }
      throw err;
    }
  }

  try {
    const [already] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    if (already) {
      await db.update(usersTable).set({
        telegramVerified: true,
        telegramId: tgUserId,
        telegramUsername: tgUsername,
        ...phoneFields(phones),
        updatedAt: new Date(),
      }).where(eq(usersTable.id, userId));
    } else {
      const pending = await getLivePendingRegistration(userId);
      if (!pending) {
        pendingVerifications.delete(chatId);
        await handleNoPayloadContact(chatId, phone, tgUserId, tgUsername, contactMessageId);
        return;
      }
      await createUserFromPending(pending, {
        phone,
        telegramId: tgUserId,
        telegramUsername: tgUsername,
      });
    }

    pendingVerifications.delete(chatId);
    console.log(`[TelegramBot] Reg verified: userId=${userId} ✅`);
    await sendVerificationSuccess(chatId, userId, contactMessageId ? [contactMessageId] : []);
  } catch (err) {
    if (err instanceof BotPhoneTakenError) {
      const existing = await findUserByPhone(phone || "");
      if (existing) {
        await sendPhoneAlreadyRegistered(chatId, existing, phone || "");
        return;
      }
    }
    console.error("[TelegramBot] DB update failed:", err);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
    });
  }
}

async function handleNoPayloadContact(
  chatId: number,
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
  contactMessageId?: number,
) {
  pendingNoPayloadLogins.delete(chatId);

  if (!phone) return;

  const [knownChat] = await db
    .select()
    .from(usersTable)
    .where(and(eq(usersTable.telegramId, tgUserId), isNull(usersTable.deletedAt)))
    .limit(1);
  if (knownChat) {
    await sendVerificationSuccess(chatId, knownChat.id, contactMessageId ? [contactMessageId] : []);
    return;
  }

  const existingUser = await findUserByPhone(phone);

  if (existingUser) {
    try {
      const phones = await planSharedBarberPhone(existingUser.id, phone);
      await db
        .update(usersTable)
        .set({
          telegramVerified: true,
          telegramId: tgUserId,
          telegramUsername: tgUsername,
          ...phoneFields(phones),
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, existingUser.id));
    } catch (err) {
      if (err instanceof BotPhoneTakenError) {
        const owner = await findUserByPhone(phone);
        if (owner) {
          await sendPhoneAlreadyRegistered(chatId, owner, phone);
          return;
        }
      }
      console.error("[TelegramBot] NoPayload re-verify failed:", err);
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
      });
      return;
    }

    console.log(`[TelegramBot] NoPayload re-verified: userId=${existingUser.id} ✅`);
    await sendVerificationSuccess(chatId, existingUser.id, contactMessageId ? [contactMessageId] : []);
    return;
  }

  // Phone not in DB. Only the signup THIS chat opened the bot link for may be finished
  // here. The bot never guesses "the newest signup", so strangers cannot take it.
  const pending = await findPendingByChat(chatId);
  if (pending) {
    try {
      const created = await createUserFromPending(pending, {
        phone,
        telegramId: tgUserId,
        telegramUsername: tgUsername,
      });
      console.log(`[TelegramBot] NoPayload pending verified: userId=${created.id} ✅`);
      await sendVerificationSuccess(chatId, created.id, contactMessageId ? [contactMessageId] : []);
    } catch (err) {
      if (err instanceof BotPhoneTakenError) {
        const owner = await findUserByPhone(phone);
        if (owner) {
          await sendPhoneAlreadyRegistered(chatId, owner, phone);
          return;
        }
      }
      console.error("[TelegramBot] Pending signup save failed:", err);
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: "Xatolik yuz berdi. Iltimos, qayta harakat qiling.",
      });
    }
    return;
  }

  await sendNotRegistered(chatId, "uz");
}

/** Cancel the still-open booking and refresh that client's visit count. */
async function cancelOpenBooking(barberId: string, isoDate: string, startTime: string) {
  const rows = await db
    .update(bookingsTable)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(and(
      eq(bookingsTable.barberId, barberId),
      eq(bookingsTable.date, isoDate),
      eq(bookingsTable.startTime, startTime),
      eq(bookingsTable.status, "confirmed"),
    ))
    .returning({ clientId: bookingsTable.clientId, barberId: bookingsTable.barberId });
  for (const row of rows) {
    await syncClientMetrics(row.clientId, row.barberId);
  }
}

// ──────────────────────────────────────────────────────────────
// Cancel flow handler
// ──────────────────────────────────────────────────────────────

async function handleConfirmCancel(chatId: number, sessionId: string) {
  const [session] = await db
    .select()
    .from(bookingSessionsTable)
    .where(eq(bookingSessionsTable.sessionId, sessionId))
    .limit(1);

  if (!session) {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Bron topilmadi." });
    return;
  }

  let data: BookingData;
  try { data = JSON.parse(session.bookingData) as BookingData; } catch {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Xatolik yuz berdi." });
    return;
  }

  await db
    .update(bookingSessionsTable)
    .set({ status: "cancelled" })
    .where(eq(bookingSessionsTable.sessionId, sessionId));

  // Also cancel the matching entry in bookingsTable (if it was inserted by confirmBookingSession)
  try {
    await cancelOpenBooking(session.barberId, toISODate(data.date), data.time);
  } catch (err) {
    console.warn("[Bot] bookingsTable cancel skipped:", (err as Error).message);
  }

  log("booking_cancelled", {
    sessionId,
    barberId: session.barberId,
    telegramUserId: session.clientTelegramId || undefined,
  });

  let cancelLang: ClientLang = "uz";
  try { cancelLang = asClientLang(data.lang); } catch { /* uz */ }
  await callTelegram("sendMessage", { chat_id: chatId, text: ct(cancelLang, "Bron bekor qilindi \u274C", "Запись отменена \u274C") });

  if (!session.clientTelegramId || session.cancelNotificationSent) return;

  const clientFirstName = session.clientName?.split(" ")[0] || ct(cancelLang, "Mijoz", "Клиент");
  const [rebookBarber] = await db
    .select({ username: usersTable.username })
    .from(usersTable)
    .where(eq(usersTable.id, session.barberId))
    .limit(1);
  const reBookUrl = rebookUrl(rebookBarber?.username);

  if (!validateAppUrl(reBookUrl)) {
    await callTelegram("sendMessage", {
      chat_id: Number(session.clientTelegramId),
      text: ct(cancelLang, `Uzr, <b>${clientFirstName}</b>! \uD83D\uDE4F\n\nSizning ${formatDateLabel(data.date)}, <b>${data.time}</b> dagi navbatingiz bekor qilindi.\n\nXatolik yuz berdi. Iltimos, ilovaga qo\u02BBlda kiring.`, `Извините, <b>${clientFirstName}</b>! \uD83D\uDE4F\n\nВаша запись ${formatDateLabelRu(data.date)}, <b>${data.time}</b> отменена.\n\nПроизошла ошибка. Откройте приложение вручную.`),
      parse_mode: "HTML",
    });
  } else {
    await callTelegram("sendMessage", {
      chat_id: Number(session.clientTelegramId),
      text: ct(cancelLang, `Uzr, <b>${clientFirstName}</b>! \uD83D\uDE4F\n\nSizning ${formatDateLabel(data.date)}, <b>${data.time}</b> dagi navbatingiz bekor qilindi.\n\nQulay boshqa vaqtni tanlash uchun quyidagi tugmani bosing:`, `Извините, <b>${clientFirstName}</b>! \uD83D\uDE4F\n\nВаша запись ${formatDateLabelRu(data.date)}, <b>${data.time}</b> отменена.\n\nВыберите другое удобное время по кнопке:`),
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: ct(cancelLang, "\uD83D\uDCC5 Qayta bron qilish", "\uD83D\uDCC5 Записаться снова"), url: reBookUrl }]],
      },
    });
  }

  await db
    .update(bookingSessionsTable)
    .set({ cancelNotificationSent: true })
    .where(eq(bookingSessionsTable.sessionId, sessionId));

  log("cancel_client_notified", { sessionId, telegramUserId: session.clientTelegramId });
}

// ──────────────────────────────────────────────────────────────
// Customer cancel flow handler
// ──────────────────────────────────────────────────────────────

async function handleCustomerConfirmCancel(chatId: number, sessionId: string) {
  const [session] = await db
    .select()
    .from(bookingSessionsTable)
    .where(eq(bookingSessionsTable.sessionId, sessionId))
    .limit(1);

  if (!session) {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Bron topilmadi." });
    return;
  }
  if (session.status !== "confirmed") {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: session.status === "cancelled"
        ? "Bu bron allaqachon bekor qilingan."
        : "Bron topilmadi yoki muddati tugagan.",
    });
    return;
  }

  let data: BookingData;
  try { data = JSON.parse(session.bookingData) as BookingData; } catch {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Xatolik yuz berdi." });
    return;
  }

  await db.update(bookingSessionsTable)
    .set({ status: "cancelled" })
    .where(eq(bookingSessionsTable.sessionId, sessionId));

  // Also cancel the matching entry in bookingsTable
  try {
    await cancelOpenBooking(session.barberId, toISODate(data.date), data.time);
  } catch (err) {
    console.warn("[Bot] bookingsTable customer-cancel skipped:", (err as Error).message);
  }

  log("booking_cancelled_by_customer", { sessionId, barberId: session.barberId, telegramUserId: String(chatId) });

  const [pageBarber] = await db
    .select({ username: usersTable.username })
    .from(usersTable)
    .where(eq(usersTable.id, session.barberId))
    .limit(1);
  const savedPage = data.barberPageLink && validateAppUrl(data.barberPageLink) ? data.barberPageLink : "";
  let barberPageLink = rebookUrl(pageBarber?.username);
  try {
    const parsed = savedPage ? new URL(savedPage) : null;
    const path = parsed?.pathname.replace(/\/$/, "") || "";
    if (parsed && path && path !== "/") {
      parsed.searchParams.set("bron", "1");
      barberPageLink = parsed.toString();
    }
  } catch {
    // The saved page link is unusable. The username link above stays.
  }

  const clientLang = asClientLang(data.lang);
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: ct(
      clientLang,
      `\u2705 <b>Broningiz bekor qilindi!</b>\n\n` +
      `${formatDateLabel(data.date)}, soat <b>${data.time}</b> dagi navbat bekor qilindi.\n\n` +
      `Qayta bron qilish uchun quyidagi tugmani bosing:`,
      `\u2705 <b>Запись отменена!</b>\n\n` +
      `Запись ${formatDateLabelRu(data.date)} в <b>${data.time}</b> отменена.\n\n` +
      `Чтобы записаться снова, нажмите кнопку:`,
    ),
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [[{ text: ct(clientLang, "\uD83D\uDD04 Qayta bron qilish", "\uD83D\uDD04 Записаться снова"), url: barberPageLink }]],
    },
  });

  // Notify barber with full details
  const [barber] = await db.select().from(usersTable).where(eq(usersTable.id, session.barberId)).limit(1);
  const cancelChat = barber ? await bindBarberTelegramChat(barber) : null;
  if (cancelChat && barber.notifCancellation !== false) {
    const clientFirstName = session.clientName?.split(" ")[0] || "Mijoz";
    const clientPhone     = session.clientPhone ? `\n\uD83D\uDCDE ${session.clientPhone}` : "";
    const serviceNames    = data.services.map(s => s.name).join(", ");
    let entryMarkup = null;
    try { entryMarkup = await barberEntryMarkup(cancelChat); } catch { /* keep the cancel text */ }
    const cancelText =
        `\u26A0\uFE0F <b>Bron bekor qilindi!</b>\n\n` +
        `\uD83D\uDC64 Mijoz: ${clientFirstName}${clientPhone}\n` +
        `\uD83D\uDCC5 Sana va vaqt: ${formatDateLabel(data.date)}, <b>${data.time}</b>\n` +
        `\u2702\uFE0F Xizmat: ${serviceNames}\n\n` +
        `Ushbu vaqt slot kalendaringizda avtomatik bo\u02BBshatildi.`;
    const cancelBody = {
      chat_id: Number(cancelChat),
      text: cancelText,
      parse_mode: "HTML",
    };
    const cancelSent = await callTelegram("sendMessage", {
      ...cancelBody,
      ...(entryMarkup ? { reply_markup: entryMarkup } : {}),
    }).catch(() => null) as { ok?: boolean } | null;
    if (!cancelSent?.ok && entryMarkup) {
      await callTelegram("sendMessage", cancelBody).catch(() => {});
    }
  }
}

// ──────────────────────────────────────────────────────────────
// Barber notification (exported — called when session confirmed)
// ──────────────────────────────────────────────────────────────

const BARBER_SELF_CANCEL_TEXT =
  "🚫 Bron bekor qilindi!\nUshbu bron siz (sartarosh) tomonidan muvaffaqiyatli bekor qilindi. O'sha vaqt yana bo'shatildi.";

function barberCancelKeyboard(bookingId: string, ru = false) {
  return {
    inline_keyboard: [[
      { text: ru ? "❌ Отменить запись" : "❌ Bronni bekor qilish", callback_data: `bcan_${bookingId}` },
    ]],
  };
}

function barberCancelConfirmKeyboard(bookingId: string) {
  return {
    inline_keyboard: [[
      { text: "✅ Ha, bekor qilish", callback_data: `bcyes_${bookingId}` },
      { text: "❌ Yo'q, qoldirish", callback_data: `bcno_${bookingId}` },
    ]],
  };
}

export async function eraseBookingAndFreeSlot(bookingId: string): Promise<boolean> {
  const [booking] = await db.select().from(bookingsTable).where(eq(bookingsTable.id, bookingId)).limit(1);
  if (!booking) return false;
  await db.delete(bookingSessionsTable).where(eq(bookingSessionsTable.bookingId, bookingId));
  await db.delete(bookingsTable).where(eq(bookingsTable.id, bookingId));
  await syncClientMetrics(booking.clientId, booking.barberId).catch(() => undefined);
  return true;
}

function cancelledBookingText(clientName: string, date: string, time: string): string {
  return [
    "🚫 Bron bekor qilindi!",
    "",
    `👤 Mijoz: ${clientName}`,
    `📅 Vaqt: ${formatDateLabel(date)}, ${time}`,
    "",
    "Ushbu bron bekor qilindi va vaqt yana bo'shatildi.",
  ].join("\n");
}

async function rememberBarberNotice(bookingId: string | null | undefined, sent: unknown) {
  const messageId = (sent as { ok?: boolean; result?: { message_id?: number } } | null)?.result?.message_id;
  const ok = (sent as { ok?: boolean } | null)?.ok;
  if (!bookingId || !ok || typeof messageId !== "number") return;
  await db.update(bookingsTable)
    .set({ barberNoticeMessageId: String(messageId) })
    .where(eq(bookingsTable.id, bookingId))
    .catch(() => undefined);
}

export async function editBarberBookingCancelled(booking: {
  id: string;
  barberId: string;
  clientName: string;
  date: string;
  startTime: string;
  barberNoticeMessageId: string | null;
}): Promise<void> {
  if (!booking.barberNoticeMessageId) return;
  const [barber] = await db
    .select({
      id: usersTable.id,
      telegramId: usersTable.telegramId,
      phone: usersTable.phone,
      botPhone: usersTable.botPhone,
      name: usersTable.name,
    })
    .from(usersTable)
    .where(eq(usersTable.id, booking.barberId))
    .limit(1);
  const noticeChat = barber ? await bindBarberTelegramChat(barber) : null;
  if (!noticeChat) return;
  await callTelegram("editMessageText", {
    chat_id: Number(noticeChat),
    message_id: Number(booking.barberNoticeMessageId),
    text: cancelledBookingText(booking.clientName, booking.date, booking.startTime.slice(0, 5)),
    reply_markup: { inline_keyboard: [] },
  });
}

export async function notifyBarberSelfCancel(barberId: string): Promise<void> {
  const [barber] = await db
    .select({
      id: usersTable.id,
      telegramId: usersTable.telegramId,
      phone: usersTable.phone,
      botPhone: usersTable.botPhone,
      name: usersTable.name,
    })
    .from(usersTable)
    .where(eq(usersTable.id, barberId))
    .limit(1);
  const selfChat = barber ? await bindBarberTelegramChat(barber) : null;
  if (!selfChat) return;
  let entryMarkup = null;
  try { entryMarkup = await barberEntryMarkup(selfChat); } catch { /* the note must still go out */ }
  await callTelegram("sendMessage", {
    chat_id: Number(selfChat),
    text: BARBER_SELF_CANCEL_TEXT,
    ...(entryMarkup ? { reply_markup: entryMarkup } : {}),
  });
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Phone number that opens the dialer when tapped. */
function phoneLinkHtml(raw: string | null): string {
  if (!raw) return "—";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "—";
  const e164 = `+${digits}`;
  let pretty = e164;
  if (digits.startsWith("998") && digits.length >= 12) {
    const local = digits.slice(3, 12);
    pretty = `+998 ${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5, 7)} ${local.slice(7, 9)}`;
  }
  return `<a href="tel:${e164}">${pretty}</a>`;
}

export async function sendBarberBookingNotification(
  barberId: string,
  sessionId: string,
  data: BookingData,
  clientName: string,
  clientPhone: string | null,
) {
  try {
    const [barber] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, barberId))
      .limit(1);

    const chat = barber ? await bindBarberTelegramChat(barber) : null;
    if (!chat) {
      log("barber_no_telegram", { barberId, sessionId });
      return;
    }

    // This switch stops only the barber's "new booking" alert.
    // The client's confirmation is sent separately and must still go out.
    if (barber.notifNewBooking === false) {
      log("barber_new_booking_muted", { barberId, sessionId });
      return;
    }

    const [session] = await db
      .select()
      .from(bookingSessionsTable)
      .where(eq(bookingSessionsTable.sessionId, sessionId))
      .limit(1);

    if (session?.notificationSent) {
      log("notification_already_sent", { barberId, sessionId });
      return;
    }

    const serviceNames = data.services.map(s => s.name).join(", ");
    const ru = barber.lang === "ru";
    const when = ru ? formatDateLabelRu(data.date) : formatDateLabel(data.date);
    const price = Number(data.totalPrice || 0).toLocaleString(ru ? "ru-RU" : "uz-UZ");
    const text = ru
      ? `✂️ <b>НОВАЯ ЗАПИСЬ!</b>\n\n` +
        `👤 <b>Клиент:</b> ${escapeHtml(clientName)}\n` +
        `📞 <b>Тел:</b> ${phoneLinkHtml(clientPhone)}\n` +
        `💇 <b>Услуга:</b> ${escapeHtml(serviceNames)}\n` +
        `📅 <b>Дата:</b> ${when}\n` +
        `⏰ <b>Время:</b> ${data.time}\n` +
        `💵 <b>Цена:</b> ${price} сум\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🌐 <i>Клиент записался через страницу. Запись добавлена в календарь.</i>`
      : `✂️ <b>YANGI BRON TUSHDI!</b>\n\n` +
        `👤 <b>Mijoz:</b> ${escapeHtml(clientName)}\n` +
        `📞 <b>Tel:</b> ${phoneLinkHtml(clientPhone)}\n` +
        `💇 <b>Xizmat:</b> ${escapeHtml(serviceNames)}\n` +
        `📅 <b>Sana:</b> ${when}\n` +
        `⏰ <b>Vaqt:</b> ${data.time}\n` +
        `💵 <b>Narxi:</b> ${price} so'm\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🌐 <i>Ushbu bron mijoz tomonidan sahifa orqali band qilindi va kalendaringizga qo'shildi.</i>`;

    let entryState = null;
    try { entryState = await barberEntryState(chat); } catch { /* the alert must still go out */ }
    const cancelButton = session?.bookingId
      ? barberCancelKeyboard(session.bookingId, ru)
      : {
          inline_keyboard: [[
            { text: ru ? "❌ Отменить запись" : "❌ Bronni bekor qilish", callback_data: `cancel_booking_${sessionId}` },
          ]],
        };
    const sent = await sendNoticeWithEntry({
      chatId: chat,
      text,
      entry: entryState?.justShown ? entryState.keyboard : null,
      inline: cancelButton,
    });
    if (!sent?.ok) return;
    await rememberBarberNotice(session?.bookingId, sent);

    await db
      .update(bookingSessionsTable)
      .set({ notificationSent: true })
      .where(eq(bookingSessionsTable.sessionId, sessionId));

    log("barber_notified", {
      barberId,
      sessionId,
      telegramUserId: chat,
    });
  } catch (err) {
    log("barber_notification_error", { barberId, sessionId, error: String(err) });
  }
}

// ──────────────────────────────────────────────────────────────
// Direct CRM booking notification (called from bookings route)
// ──────────────────────────────────────────────────────────────
export async function sendDirectBookingNotification(params: {
  barberId: string;
  bookingId: string;
  clientName: string;
  clientPhone: string | null;
  serviceName: string | null;
  date: string;
  time: string;
  price: number;
}): Promise<void> {
  try {
    const [barber] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, params.barberId))
      .limit(1);

    const chat = barber ? await bindBarberTelegramChat(barber) : null;
    if (!chat) return;
    if (barber.notifNewBooking === false) return;

    const serviceLine = params.serviceName || "Belgilanmagan";

    // Format date: "2026-07-23" → "23-Iyul"
    const months = ["Yanvar","Fevral","Mart","Aprel","May","Iyun","Iyul","Avgust","Sentabr","Oktabr","Noyabr","Dekabr"];
    const parts = params.date.split("-").map(Number);
    const monthIdx = (parts[1] ?? 1) - 1;
    const dateLabel = `${parts[2]}-${months[monthIdx]}`;

    const text =
      `\u2702\uFE0F <b>YANGI BRON TUSHDI!</b>\n\n` +
      `\uD83D\uDC64 Mijoz: ${escapeHtml(params.clientName)}\n` +
      `\uD83D\uDCDE Tel: ${phoneLinkHtml(params.clientPhone)}\n` +
      `\uD83D\uDC88 Xizmat: ${escapeHtml(serviceLine)}\n` +
      `\uD83D\uDCC5 Sana: ${dateLabel}\n` +
      `\u23F0 Vaqt: ${params.time}\n` +
      `\uD83D\uDCB5 Narxi: ${params.price.toLocaleString()} SO\u02BCM\n\n` +
      `\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n` +
      `Ushbu bron sartarosh tomonidan ilova orqali qo\u2018shildi.`;

    let entryState = null;
    try { entryState = await barberEntryState(chat); } catch { /* the alert must still go out */ }
    const sent = await sendNoticeWithEntry({
      chatId: chat,
      text,
      entry: entryState?.justShown ? entryState.keyboard : null,
      inline: barberCancelKeyboard(params.bookingId),
    });
    if (!sent?.ok) return;
    await rememberBarberNotice(params.bookingId, sent);

    log("direct_booking_notified", { barberId: params.barberId, telegramUserId: chat });
  } catch (err) {
    // Non-blocking — never crash the booking flow
    log("direct_booking_notify_error", { barberId: params.barberId, error: String(err) });
  }
}

// ──────────────────────────────────────────────────────────────
// Booking flow — customer-facing booking verification
// ──────────────────────────────────────────────────────────────

interface BookingData {
  barberName:     string;
  barberAddress:  string;
  mapLink:        string;
  barberPageLink: string;
  isTeam:         boolean;
  teamBarberName: string | null;
  date:           string;
  time:           string;
  totalPrice:     number;
  services:       { name: string; nameRu?: string | null; price: number; duration: number }[];
  lang?:          string;
}

function parseBookingPayload(payload: string): { sessionId?: string; bookingId?: string } | null {
  const legacy = payload.match(/^booking_([a-f0-9]{8,20})$/i);
  if (legacy) return { sessionId: legacy[1] };
  const web = payload.match(/^bk_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (web) return { bookingId: web[1] };
  return null;
}

const UZ_MONTHS = ["Yanvar","Fevral","Mart","Aprel","May","Iyun","Iyul","Avgust","Sentabr","Oktabr","Noyabr","Dekabr"];
const UZ_DAYS   = ["Yakshanba","Dushanba","Seshanba","Chorshanba","Payshanba","Juma","Shanba"];

function parseBookingDateTimeInBot(data: BookingData): Date | null {
  try {
    let dateStr = data.date;
    if (dateStr === "today" || dateStr === "bugun") {
      dateStr = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tashkent" });
    } else if (dateStr === "tomorrow" || dateStr === "ertaga") {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      dateStr = d.toLocaleDateString("sv-SE", { timeZone: "Asia/Tashkent" });
    }
    const [hours, minutes] = data.time.split(":").map(Number);
    const dt = new Date(
      `${dateStr}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00+05:00`,
    );
    return isNaN(dt.getTime()) ? null : dt;
  } catch {
    return null;
  }
}

function formatDateLabelRu(dateStr: string): string {
  if (dateStr === "today" || dateStr === "bugun") return "Сегодня";
  if (dateStr === "tomorrow" || dateStr === "ertaga") return "Завтра";
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const months = ["января","февраля","марта","апреля","мая","июня","июля","августа","сентября","октября","ноября","декабря"];
    const days = ["вс","пн","вт","ср","чт","пт","сб"];
    return `${d.getDate()} ${months[d.getMonth()]} (${days[d.getDay()]})`;
  } catch { return dateStr; }
}

function clientDateLabel(dateStr: string, lang: ClientLang): string {
  return lang === "ru" ? formatDateLabelRu(dateStr) : formatDateLabel(dateStr);
}

function formatDateLabel(dateStr: string): string {
  if (dateStr === "today"    || dateStr === "bugun")  return "Bugun";
  if (dateStr === "tomorrow" || dateStr === "ertaga") return "Ertaga";
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return `${d.getDate()}-${UZ_MONTHS[d.getMonth()]} (${UZ_DAYS[d.getDay()]})`;
  } catch { return dateStr; }
}

function toISODate(dateStr: string): string {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tashkent" });
  if (dateStr === "today" || dateStr === "bugun") return today;
  if (dateStr === "tomorrow" || dateStr === "ertaga") {
    const [y, m, d] = today.split("-").map(Number);
    return new Date(Date.UTC(y || 1970, (m || 1) - 1, (d || 1) + 1)).toISOString().slice(0, 10);
  }
  return dateStr;
}

function addMinutes(timeStr: string, mins: number): string {
  const [h = 0, m = 0] = timeStr.split(":").map(Number);
  const total = h * 60 + m + mins;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

async function sendBookingWelcome(
  chatId: number,
  firstName: string,
  sessionId: string,
  data: BookingData,
) {
  const barberLine = data.isTeam && data.teamBarberName
    ? `\n🧑‍🦱 Usta: <b>${data.teamBarberName}</b>`
    : "";
  const serviceNames = data.services.map((s: { name: string }) => s.name).join(", ");

  const text = `Xush kelibsiz! 💈\n\nBu bot orqali siz:\n• Online navbatga yozilasiz\n• Bronlaringizni tasdiqlaysiz\n• Eslatmalarni olasiz\n• Chegirmalar va aksiyalar haqida xabardor bo'lasiz\n\n💈 Sahifamiz:\n${data.barberPageLink}\n\n━━━━━━━━━━━━━━\n<b>Bron ma'lumotlari:</b>${barberLine}\n✂️ Xizmat: <b>${serviceNames}</b>\n🕒 Vaqt: <b>${formatDateLabel(data.date)}, ${data.time}</b>\n━━━━━━━━━━━━━━\n\n👇 Bronni tasdiqlash uchun tugmani bosing`;

  await callTelegram("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [{ text: "✅ Tasdiqlash", callback_data: `book_confirm_${sessionId}` }],
      ],
    },
  });
}

async function sendBookingAlreadyDone(chatId: number, data: BookingData) {
  const barberLine = data.isTeam && data.teamBarberName
    ? `\n🧑‍🦱 Usta: ${data.teamBarberName}` : "";
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: `✅ Bu bron allaqachon tasdiqlangan!\n${barberLine}\n🕒 ${formatDateLabel(data.date)}, ${data.time}`,
    reply_markup: {
      inline_keyboard: [[{ text: "🌐 Ilovaga qaytish", url: data.barberPageLink }]],
    },
  });
}

async function sendExpiredSession(chatId: number) {
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: "❗ Bu bron allaqachon yakunlangan yoki eskirgan.\n\nYangi bron qilish uchun barber sahifasiga qayting.",
  });
}

async function confirmBookingSession(
  chatId: number,
  sessionId: string,
  tgUserId: string,
  firstName: string,
  tgUsername: string | null,
  phone?: string,
  presentation: "legacy" | "web" = "legacy",
) {
  const [session] = await db
    .select()
    .from(bookingSessionsTable)
    .where(eq(bookingSessionsTable.sessionId, sessionId))
    .limit(1);

  if (!session) { await sendExpiredSession(chatId); return; }
  if (session.status === "expired") { await sendExpiredSession(chatId); return; }
  if (session.status === "confirmed") {
    let data: BookingData;
    try { data = JSON.parse(session.bookingData) as BookingData; } catch { return; }
    await sendBookingAlreadyDone(chatId, data);
    return;
  }

  let data: BookingData;
  try { data = JSON.parse(session.bookingData) as BookingData; } catch {
    await callTelegram("sendMessage", { chat_id: chatId, text: "Xatolik yuz berdi. Iltimos qayta urining.", reply_markup: { remove_keyboard: true } });
    return;
  }

  const typedPhone = phone || session.clientPhone || null;
  const effectivePhone = typedPhone ? (normalizePhone(typedPhone) ?? typedPhone) : null;

  // Update session
  await db.update(bookingSessionsTable).set({
    status: "confirmed",
    clientTelegramId: tgUserId,
    clientName: firstName,
    clientTelegramUsername: tgUsername,
    clientPhone: effectivePhone,
  }).where(eq(bookingSessionsTable.sessionId, sessionId));

  // Upsert client record: search by phone first, then telegramId, then create new
  let clientId: string | null = null;
  try {
    const bookingDate = new Date();

    // Prefer a phone match (any spelling of the number), fall back to the Telegram id
    let existing: typeof clientsTable.$inferSelect | null | undefined =
      effectivePhone ? await findClientByPhone(session.barberId, effectivePhone) : null;
    if (!existing) {
      [existing] = await db
        .select()
        .from(clientsTable)
        .where(and(eq(clientsTable.barberId, session.barberId), eq(clientsTable.telegramId, tgUserId)))
        .limit(1);
    }

    if (existing) {
      await db.update(clientsTable)
        .set({
          name: firstName,
          ...(effectivePhone && { phone: effectivePhone }),
          telegramId: tgUserId,
          updatedAt: bookingDate,
        })
        .where(eq(clientsTable.id, existing.id));
      clientId = existing.id;
    } else {
      const [newClient] = await db.insert(clientsTable).values({
        barberId: session.barberId,
        name: firstName,
        phone: effectivePhone || null,
        telegramId: tgUserId,
        status: "new",
        visitCount: 0,
        totalSpent: "0",
      }).returning();
      clientId = newClient.id;
    }
  } catch (err) {
    console.warn("[Bot] client upsert skipped:", (err as Error).message);
  }

  // Insert into bookings table.
  // Skip if the fast-path (tgCustomer) already created the row and linked it
  // via session.bookingId — prevents duplicate entries in dashboard/analytics.
  const shownName = session.clientName || firstName;
  let bookingRowId = session.bookingId;
  if (!session.bookingId) {
    try {
      const totalDur = data.services.reduce((a, s) => a + (s.duration || 0), 0);
      const [inserted] = await db.insert(bookingsTable).values({
        barberId: session.barberId,
        clientId: clientId || null,
        clientName: shownName,
        serviceName: data.services.map(s => s.name).join(", "),
        date: toISODate(data.date),
        startTime: data.time,
        endTime: addMinutes(data.time, totalDur || 30),
        price: String(data.totalPrice),
        status: "confirmed",
        clientLang: asClientLang(data.lang),
      }).returning();
      bookingRowId = inserted?.id ?? null;
      if (bookingRowId) {
        await db.update(bookingSessionsTable)
          .set({ bookingId: bookingRowId })
          .where(eq(bookingSessionsTable.sessionId, sessionId));
      }
    } catch (err) {
      console.warn("[Bot] bookings insert skipped:", (err as Error).message);
    }
  } else {
    await db.update(bookingsTable)
      .set({
        status: "confirmed",
        clientName: shownName,
        clientLang: asClientLang(data.lang),
        ...(clientId ? { clientId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(bookingsTable.id, session.bookingId));
  }

  log("booking_confirmed", { sessionId, telegramUserId: tgUserId, barberId: session.barberId });

  if (presentation === "web") {
    if (bookingRowId) {
      await deliverBookingReceipt(bookingRowId, {
        telegramId: tgUserId,
        phone: effectivePhone,
        keepConfirmed: true,
      }).catch(() => false);
    }
    await deleteBookingPrompts(chatId);
    sendBarberBookingNotification(
      session.barberId, sessionId, data, shownName, effectivePhone,
    ).catch(err => console.error("[Bot] barber notification failed:", err));
    return;
  }

  const receiptSent = bookingRowId
    ? await deliverBookingReceipt(bookingRowId, { telegramId: tgUserId, phone: effectivePhone }).catch(() => false)
    : false;
  if (receiptSent) {
    sendBarberBookingNotification(
      session.barberId, sessionId, data, shownName, effectivePhone,
    ).catch(err => console.error("[Bot] barber notification failed:", err));
    return;
  }

  const serviceNames = serviceLabel(data.lang, data.services, data.services.map((s) => s.name).join(", "));
  const [barberRow] = await db
    .select({
      id: usersTable.id,
      name: usersTable.name,
      brandName: usersTable.brandName,
      address: usersTable.address,
      mapLink: usersTable.mapLink,
      latitude: usersTable.latitude,
      longitude: usersTable.longitude,
      phone: usersTable.phone,
      phoneVisible: usersTable.phoneVisible,
      username: usersTable.username,
      telegramId: usersTable.telegramId,
      cancelLimit: usersTable.clientCancelLimit,
    })
    .from(usersTable)
    .where(eq(usersTable.id, session.barberId))
    .limit(1);

  const isoDate = toISODate(data.date);
  const minutesLeft = (new Date(`${isoDate}T${data.time}:00+05:00`).getTime() - Date.now()) / 60000;
  const receipt = barberRow
    ? clientReceiptMessage({
        barber: {
          ...barberRow,
          address: barberRow.address || data.barberAddress || null,
          mapLink: barberRow.mapLink || data.mapLink || null,
          cancelLimit: normalizeCancelLimit(barberRow.cancelLimit),
        },
        clientName: shownName,
        service: serviceNames,
        price: data.totalPrice,
        date: isoDate,
        time: data.time,
        minutesLeft,
        bookingId: bookingRowId,
        lang: asClientLang(data.lang),
      })
    : {
        text: ct(asClientLang(data.lang), `🥳 <b>Broningiz qabul qilindi, ${shownName}!</b>\n\n✂️ Xizmat: ${serviceNames}\n📅 Sana: ${formatDateLabel(data.date)}\n⏰ Vaqt: ${data.time}`, `🥳 <b>Запись принята, ${shownName}!</b>\n\n✂️ Услуга: ${serviceLabel(data.lang, data.services, serviceNames)}\n📅 Дата: ${formatDateLabelRu(data.date)}\n⏰ Время: ${data.time}`),
        reply_markup: clientMenuKeyboard(asClientLang(data.lang)),
        cancelMarkup: null,
      };

  const sent = await callTelegram("sendMessage", {
    chat_id: chatId,
    text: receipt.text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(receipt.reply_markup ? { reply_markup: receipt.reply_markup } : {}),
  }) as { ok?: boolean } | null;
  if (sent?.ok && receipt.cancelMarkup) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: ct(asClientLang(data.lang), "Bronni bekor qilmoqchi bo‘lsangiz, shu tugmani bosing.", "Если хотите отменить запись, нажмите кнопку."),
      reply_markup: receipt.cancelMarkup,
    });
  }

  if (sent?.ok && bookingRowId) {
    await db.update(bookingsTable).set({
      clientTelegramId: tgUserId,
      clientConfirmed: true,
      status: "confirmed",
      updatedAt: new Date(),
    }).where(eq(bookingsTable.id, bookingRowId));
  }

  // Notify barber
  sendBarberBookingNotification(
    session.barberId, sessionId, data, shownName, effectivePhone,
  ).catch(err => console.error("[Bot] barber notification failed:", err));
}

async function handleBookingStart(
  chatId: number,
  ref: { sessionId?: string; bookingId?: string },
  _from: Record<string, unknown> | undefined,
  startMessageId?: number,
) {
  const [session] = ref.bookingId
    ? await db.select().from(bookingSessionsTable).where(eq(bookingSessionsTable.bookingId, ref.bookingId)).limit(1)
    : await db.select().from(bookingSessionsTable).where(eq(bookingSessionsTable.sessionId, ref.sessionId || "")).limit(1);
  const sessionId = session?.sessionId || ref.sessionId || "";

  if (!session || session.status === "expired" || new Date() > session.expiresAt) {
    await sendExpiredSession(chatId);
    return;
  }

  if (session.status === "confirmed") {
    let data: BookingData;
    try { data = JSON.parse(session.bookingData) as BookingData; } catch { return; }
    await sendBookingAlreadyDone(chatId, data);
    return;
  }

  pendingBookingVerifications.delete(chatId);
  pendingBookingVerifications.set(chatId, sessionId);
  bookingPromptMessageIds.set(chatId, []);
  rememberBookingPrompt(chatId, startMessageId);

  // Persist the chatId→sessionId mapping in the DB so we can recover after a
  // server restart. clientTelegramId will be overwritten with the verified
  // Telegram ID when confirmBookingSession runs — here it just stores the
  // chatId as a temporary placeholder.
  try {
    await db
      .update(bookingSessionsTable)
      .set({ clientTelegramId: String(chatId) })
      .where(eq(bookingSessionsTable.sessionId, sessionId));
  } catch (err) {
    console.warn("[Bot] handleBookingStart: could not persist chatId:", err);
  }

  let greetLang: ClientLang = "uz";
  try {
    greetLang = asClientLang((JSON.parse(session.bookingData) as BookingData).lang);
  } catch { /* keep Uzbek */ }
  const greetName = session.clientName?.trim() || ct(greetLang, "mijoz", "клиент");
  const greet = await callTelegram("sendMessage", {
    chat_id: chatId,
    text: ct(
      greetLang,
      `Salom, ${greetName}!\nBroningizni yakunlash uchun pastdagi tugmani bosib telefon raqamingizni yuboring:`,
      `Здравствуйте, ${greetName}!\nЧтобы завершить запись, нажмите кнопку и отправьте номер телефона:`,
    ),
    reply_markup: {
      keyboard: [[{ text: greetLang === "ru" ? PHONE_BUTTON_RU : PHONE_BUTTON_UZ, request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  }) as { result?: { message_id?: number } } | null;
  rememberBookingPrompt(chatId, greet?.result?.message_id);
}

async function handleBookingContact(
  chatId: number,
  phone: string | null,
  tgUserId: string,
  tgUsername: string | null,
  from: Record<string, unknown> | undefined,
  contactMessageId?: number,
) {
  const sessionId = pendingBookingVerifications.get(chatId);
  pendingBookingVerifications.delete(chatId);

  if (!sessionId) {
    const lostLang = await clientChatLang(chatId);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: ct(lostLang, "Xatolik yuz berdi. Iltimos, sahifaga qaytib qayta urinib ko\u02BBring.", "Произошла ошибка. Вернитесь на страницу и попробуйте снова."),
      reply_markup: { remove_keyboard: true },
    });
    return;
  }

  if (!phone) {
    pendingBookingVerifications.set(chatId, sessionId);
    const askLang = await clientChatLang(chatId);
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: ct(askLang, "Telefon raqam olinmadi. Iltimos, tugmani bosing:", "Номер не получен. Нажмите кнопку:"),
      reply_markup: {
        keyboard: [[{ text: askLang === "ru" ? PHONE_BUTTON_ALT_RU : PHONE_BUTTON_ALT_UZ, request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
    return;
  }

  const [session] = await db
    .select()
    .from(bookingSessionsTable)
    .where(eq(bookingSessionsTable.sessionId, sessionId))
    .limit(1);

  if (!session || session.status !== "pending") {
    let contactLang: ClientLang = "uz";
    try { contactLang = asClientLang((JSON.parse(session?.bookingData || "{}") as BookingData).lang); } catch { /* uz */ }
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: session?.status === "confirmed"
        ? ct(contactLang, "Bu bron allaqachon tasdiqlangan \u2705", "Эта запись уже подтверждена \u2705")
        : ct(contactLang, "Bron muddati tugagan. Iltimos, sahifaga qaytib qayta bron qiling.", "Время записи истекло. Вернитесь на страницу и запишитесь снова."),
      reply_markup: { remove_keyboard: true },
    });
    return;
  }

  const firstName = session.clientName || (from?.first_name as string) || "Mijoz";
  rememberBookingPrompt(chatId, contactMessageId);
  await confirmBookingSession(chatId, sessionId, tgUserId, firstName, tgUsername, phone, "web");
}

function moneyLabel(value: number, lang: ClientLang = "uz"): string {
  const amount = Math.max(0, Math.round(Number(value) || 0));
  const grouped = String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${grouped} ${ct(lang, "so'm", "сум")}`;
}

function safeMapUrl(raw: string | null | undefined): string {
  const value = (raw || "").trim();
  if (!/^https?:\/\//i.test(value)) return "";
  return value;
}

async function sendUnifiedBookingReceipt(
  chatId: number,
  data: BookingData,
  clientName: string,
  _phone: string | null,
  barberId: string,
) {
  const lang = asClientLang(data.lang);
  const [barber] = await db.select().from(usersTable).where(eq(usersTable.id, barberId)).limit(1);
  const master = barber?.brandName || barber?.name || data.barberName || ct(lang, "Usta", "Мастер");
  const service = serviceLabel(lang, data.services, ct(lang, "Xizmat", "Услуга"));
  const barberPhone = plusPhone(barber?.phone);
  const map = safeMapUrl(barber?.mapLink || data.mapLink);
  const lines = [
    ct(lang, `🎉 <b>Broningiz qabul qilindi, ${escapeHtml(clientName)}!</b>`, `🎉 <b>Запись принята, ${escapeHtml(clientName)}!</b>`),
    "",
    `👤 ${ct(lang, "Usta", "Мастер")}: ${escapeHtml(master)}`,
    `✂️ ${ct(lang, "Xizmat", "Услуга")}: ${escapeHtml(service)}`,
    `💵 ${ct(lang, "Narx", "Цена")}: ${escapeHtml(moneyLabel(data.totalPrice, lang))}`,
    `📅 ${ct(lang, "Sana", "Дата")}: ${escapeHtml(clientDateLabel(data.date, lang))}`,
    `⏰ ${ct(lang, "Vaqt", "Время")}: ${escapeHtml(data.time)}`,
  ];
  if (barberPhone) lines.push(`📞 ${ct(lang, "Aloqa", "Связь")}: ${escapeHtml(barberPhone)}`);
  if (map) {
    lines.push(`🧭 ${ct(lang, "Manzil", "Адрес")}: <a href="${escapeHtml(map)}">${ct(lang, "Xaritada koʻrish 🧭", "Открыть карту 🧭")}</a>`);
  }
  lines.push(
    "",
    ct(lang, "💡 Iltimos, belgilangan vaqtdan 5-10 daqiqa ertaroq keling.", "💡 Пожалуйста, приходите на 5–10 минут раньше."),
    "",
    "━━━━━━━━━━━━━━━━━━━━",
    ct(lang, "🤖 <b>Bot haqida eslatma:</b>", "🤖 <b>О боте:</b>"),
    ct(lang, "Ushbu bot sizning shaxsiy yordamchingiz:", "Этот бот — ваш помощник:"),
    ct(lang, "• Navbatingizga oz qolganda eslatma yuboradi", "• Напомнит, когда до записи останется немного"),
    ct(lang, "• Istalgan vaqtda qayta bron qilishga yordam beradi", "• Поможет записаться снова в любое время"),
    "",
    ct(lang, "Chatni o'chirmang, qulaylikdan foydalaning!", "Не удаляйте чат — так удобнее."),
  );
  const text = lines.join("\n");
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: clientReplyKeyboard(lang),
  });
}

async function latestClientBarber(chatId: number) {
  const tg = String(chatId);
  const [booking] = await db.select().from(bookingsTable)
    .where(eq(bookingsTable.clientTelegramId, tg))
    .orderBy(desc(bookingsTable.createdAt))
    .limit(1);
  if (!booking) return null;
  const [barber] = await db.select().from(usersTable).where(eq(usersTable.id, booking.barberId)).limit(1);
  return barber ?? null;
}

async function handleClientMenu(chatId: number, text: string) {
  const kind = menuKind(text);
  const lang = await clientChatLang(chatId);
  const barber = await latestClientBarber(chatId);
  if (kind === "rebook") {
    const slug = barber?.username?.trim();
    const url = slug ? `${publicSiteUrl()}/${encodeURIComponent(slug)}?bron=1` : publicSiteUrl();
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: ct(lang, "Qayta bron qilish uchun pastdagi tugmani bosing.", "Чтобы записаться снова, нажмите кнопку ниже."),
      reply_markup: {
        inline_keyboard: [[{ text: ct(lang, "🔄 Qayta bron qilish", "🔄 Записаться снова"), web_app: { url } }]],
      },
    });
    return;
  }
  if (kind === "contact") {
    if (!barber) {
      await callTelegram("sendMessage", {
        chat_id: chatId,
        text: ct(lang, "Hali bog'laniladigan usta yo'q. Avval bron qiling.", "Пока нет мастера для связи. Сначала запишитесь."),
        reply_markup: clientReplyKeyboard(lang),
      });
      return;
    }
    const shop = barber.brandName?.trim();
    const phone = barber.phone?.trim() ? plusPhone(barber.phone) : "";
    const address = barber.address?.trim() || "";
    const map = safeMapUrl(barber.mapLink);
    const lines = [
      shop ? `💈 ${ct(lang, "Barbershop", "Барбершоп")}: ${escapeHtml(shop)}` : "",
      `👤 ${ct(lang, "Usta", "Мастер")}: ${escapeHtml(barber.name?.trim() || ct(lang, "Usta", "Мастер"))}`,
      phone ? `📞 ${ct(lang, "Tel", "Тел.")}: ${escapeHtml(phone)}` : "",
    ];
    if (address && map) {
      lines.push(`📍 ${ct(lang, "Manzil", "Адрес")}: ${escapeHtml(address)}`);
      lines.push(`📍 ${ct(lang, "Xarita", "Карта")}: <a href="${escapeHtml(map)}">${ct(lang, "Xaritadan ko'rish", "Открыть карту")}</a>`);
    }
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: lines.filter(Boolean).join("\n"),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: clientReplyKeyboard(lang),
    });
    return;
  }

  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tashkent" });
  const rows = await db.select().from(bookingsTable).where(and(
    eq(bookingsTable.clientTelegramId, String(chatId)),
    gte(bookingsTable.date, today),
    inArray(bookingsTable.status, ["pending", "confirmed"]),
    isNull(bookingsTable.deletedAt),
  )).orderBy(bookingsTable.date, bookingsTable.startTime);
  if (!rows.length) {
    await callTelegram("sendMessage", {
      chat_id: chatId,
      text: ct(lang, "Hozircha kelajakdagi bron yo'q.", "Пока нет будущих записей."),
      reply_markup: clientReplyKeyboard(lang),
    });
    return;
  }
  const limit = normalizeCancelLimit(barber?.clientCancelLimit);
  const phone = barber?.phone?.trim() ? plusPhone(barber.phone) : "";
  const lines: string[] = [];
  const buttons: { text: string; callback_data: string }[][] = [];
  for (const [i, row] of rows.entries()) {
    const time = row.startTime.slice(0, 5);
    const when = `${formatDateLabel(row.date)}, ${time} — ${row.serviceName || "Xizmat"}`;
    const start = new Date(`${row.date}T${time}:00+05:00`).getTime();
    const minutesLeft = (start - Date.now()) / 60000;
    if (minutesLeft > limit) {
      lines.push(`${i + 1}. ${when}`);
      if (buttons.length < 8) {
        const label = rows.length === 1
          ? ct(lang, "❌ Bronni bekor qilish", "❌ Отменить запись")
          : ct(lang, `❌ ${time} bronni bekor qilish`, `❌ Отменить ${time}`);
        buttons.push([{ text: label, callback_data: `cancel_${row.id}` }]);
      }
    } else {
      const warn = phone
        ? ct(lang, `⚠️ Bekor qilish vaqti tugagan. Aloqa: ${phone}`, `⚠️ Время отмены прошло. Связь: ${phone}`)
        : ct(lang, "⚠️ Bekor qilish vaqti tugagan.", "⚠️ Время отмены прошло.");
      lines.push(`${i + 1}. ${when}\n${warn}`);
    }
  }
  await callTelegram("sendMessage", {
    chat_id: chatId,
    text: `📅 <b>${ct(lang, "Mening bronlarim", "Мои записи")}</b>\n\n${lines.join("\n\n")}`,
    parse_mode: "HTML",
    ...(buttons.length
      ? { reply_markup: { inline_keyboard: buttons } }
      : { reply_markup: clientReplyKeyboard(lang) }),
  });
}

// ──────────────────────────────────────────────────────────────
// Webhook management
// ──────────────────────────────────────────────────────────────

/** Ask Telegram which bot the saved key belongs to, and use that name for every link. */
export async function refreshBotIdentity(): Promise<string> {
  if (!hasLearnedBotUsername() && getToken()) {
    const result = await callTelegram("getMe", {}) as { ok?: boolean; result?: { username?: string } } | null;
    const username = result?.result?.username?.trim() || "";
    if (username) {
      rememberBotUsername(username);
      console.log("[TelegramBot] Live bot is @" + getTelegramBotUsername());
    }
  }
  return getTelegramBotUsername();
}

export async function registerWebhook(webhookUrl: string) {
  const token = getToken();
  if (!token) {
    console.warn("[TelegramBot] TELEGRAM_BOT_TOKEN is not set — webhook not registered");
    return { ok: false, description: "Token missing" };
  }

  const secret = webhookSecretToken();
  console.log(`[TelegramBot] Registering webhook: ${webhookUrl}`);
  const result = await callTelegram("setWebhook", {
    url: webhookUrl,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
    ...(secret ? { secret_token: secret } : {}),
  });
  console.log("[TelegramBot] setWebhook result:", JSON.stringify(result));
  // Only start refusing unsigned updates once Telegram has accepted the signed registration.
  if (secret && (result as { ok?: boolean } | null)?.ok === true) webhookSignatureActive = true;
  return result;
}

let webhookSignatureActive = false;

/** True after Telegram confirmed it will sign every update it sends us. */
export function isWebhookSignatureActive(): boolean {
  return webhookSignatureActive;
}

export async function getWebhookInfo() {
  const token = getToken();
  if (!token) return { ok: false, description: "Token missing" };
  return callTelegram("getWebhookInfo", {});
}

export async function deleteWebhook() {
  return callTelegram("deleteWebhook", { drop_pending_updates: true });
}

let pollingStarted = false;

/** Local Windows has no public HTTPS URL, so Telegram webhooks cannot reach us. */
export function startDevPolling() {
  if (pollingStarted || !isBotConfigured()) return;
  pollingStarted = true;

  void (async () => {
    await deleteWebhook();
    console.log("[TelegramBot] Dev polling started (getUpdates). Talk to @" + getTelegramBotUsername());
    let offset = 0;
    while (pollingStarted) {
      const token = getToken();
      try {
        const res = await fetch(
          `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=25&allowed_updates=${encodeURIComponent(JSON.stringify(["message", "callback_query"]))}`,
        );
        const json = (await res.json()) as {
          ok?: boolean;
          result?: Array<{ update_id: number }>;
        };
        if (!json.ok) {
          console.error("[TelegramBot] getUpdates failed:", JSON.stringify(json));
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        for (const update of json.result || []) {
          offset = update.update_id + 1;
          await handleTelegramUpdate(update);
        }
      } catch (err) {
        console.error("[TelegramBot] polling error:", err);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  })();
}

export function isBotConfigured(): boolean {
  const token = getToken();
  if (!token || !token.includes(":")) return false;
  // Ignore the common BotFather placeholder pasted in local .env files.
  if (token.startsWith("123456789:")) return false;
  return true;
}
