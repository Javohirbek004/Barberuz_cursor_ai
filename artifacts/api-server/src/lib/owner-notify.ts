/**
 * Owner notifications through a separate Telegram bot.
 *
 * This bot only writes to the product owner. It never sends anything to a barber
 * or a client, and it is never used for a booking conversation.
 *
 * Setup: put the BotFather token in OWNER_BOT_TOKEN (ADMIN_BOT_TOKEN is also read).
 * The owner's numeric id comes from OWNER_TELEGRAM_ID, or from the newest private
 * chat that pressed Start on the bot — so no id has to be typed by hand.
 *
 * Every call is fire-and-forget: a missing token or a blocked bot must never break
 * registration, a booking, or a client card.
 */

const TELEGRAM_API = "https://api.telegram.org";
const TOKEN_ENV_NAMES = ["OWNER_BOT_TOKEN", "ADMIN_BOT_TOKEN"] as const;
const CHAT_ENV_NAMES = ["OWNER_TELEGRAM_ID", "ADMIN_TELEGRAM_ID", "FEEDBACKS_BOT_ID"] as const;

function clean(value: string | undefined): string {
  let text = value?.trim() ?? "";
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function looksLikeBotToken(value: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(value);
}

export function ownerBotToken(): string {
  for (const name of TOKEN_ENV_NAMES) {
    const token = clean(process.env[name]);
    if (looksLikeBotToken(token)) return token;
  }
  return "";
}

function configuredChatId(): string {
  for (const name of CHAT_ENV_NAMES) {
    const chat = clean(process.env[name]);
    if (/^-?\d{5,}$/.test(chat)) return chat;
  }
  return "";
}

let learnedChatId = "";
let learnedAt = 0;
const CHAT_TTL_MS = 10 * 60 * 1000;

function rememberChat(chatId: string): void {
  if (!chatId) return;
  learnedChatId = chatId;
  learnedAt = Date.now();
}

/** The chat id to write to: a saved id first, then the newest chat that started the bot. */
export function ownerChatId(): string {
  const configured = configuredChatId();
  if (configured) return configured;
  if (learnedChatId && Date.now() - learnedAt < CHAT_TTL_MS) return learnedChatId;
  return learnedChatId;
}

export async function ownerBotUsername(): Promise<string> {
  const token = ownerBotToken();
  if (!token) return "";
  try {
    const data = await fetch(`${TELEGRAM_API}/bot${token}/getMe`).then((r) => r.json()) as {
      ok?: boolean;
      result?: { username?: string };
    };
    return data.ok ? (data.result?.username || "") : "";
  } catch {
    return "";
  }
}

export async function sendOwnerMessage(text: string): Promise<boolean> {
  if (!text.trim()) return false;
  const token = ownerBotToken();
  if (!token) return false;
  const chatId = ownerChatId();
  if (!chatId) {
    console.warn("[OwnerBot] Destination chat is missing — open the owner bot and press Start once");
    return false;
  }
  try {
    const res = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const json = await res.json() as { ok?: boolean; description?: string };
    if (!json.ok) {
      console.warn("[OwnerBot] sendMessage rejected:", json.description || "unknown");
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[OwnerBot] sendMessage failed:", (err as Error).message);
    return false;
  }
}

/** Never awaited by callers, never throws. */
export function notifyOwner(text: string): void {
  if (!text.trim()) return;
  void sendOwnerMessage(text);
}

/** For the owner-only test button: reports whether Telegram accepted the message. */
export async function sendOwnerNow(text: string): Promise<boolean> {
  return sendOwnerMessage(text);
}

type OwnerUpdate = {
  update_id: number;
  message?: {
    chat?: { id?: number; type?: string; first_name?: string; username?: string };
    text?: string;
  };
};

function looksLikeReportCommand(text: string): boolean {
  const first = text.trim().split(/\s+/)[0]?.toLowerCase() || "";
  const bare = first.replace(/@[\w_]+$/, "");
  return bare === "/hisobot" || bare === "/report" || bare === "/start" || bare === "/help";
}

function wantsReport(text: string): boolean {
  const bare = (text.trim().split(/\s+/)[0]?.toLowerCase() || "").replace(/@[\w_]+$/, "");
  return bare === "/hisobot" || bare === "/report";
}

let pollingStarted = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Reads the owner bot's own messages, so the owner can type /hisobot and get the
 * evening report straight away. The same loop remembers the chat id, which is how
 * the bot learns where to send without asking the owner for a number.
 */
export function startOwnerBotPolling(buildReport: () => Promise<string>): void {
  if (pollingStarted) return;
  const token = ownerBotToken();
  if (!token) {
    console.log("[OwnerBot] No token — owner notifications stay off");
    return;
  }
  pollingStarted = true;

  let offset = 0;
  const tick = async (): Promise<void> => {
    if (!pollingStarted) return;
    const key = ownerBotToken();
    if (!key) {
      schedule(60_000);
      return;
    }
    try {
      const res = await fetch(
        `${TELEGRAM_API}/bot${key}/getUpdates?timeout=30&limit=20&offset=${offset}&allowed_updates=${encodeURIComponent('["message"]')}`,
      );
      const data = await res.json() as { ok?: boolean; result?: OwnerUpdate[]; description?: string };
      if (!data.ok && /conflict|webhook/i.test(data.description || "")) {
        // A leftover webhook blocks getUpdates. Remove it once and carry on.
        await fetch(`${TELEGRAM_API}/bot${key}/deleteWebhook?drop_pending_updates=false`, { method: "POST" })
          .catch(() => undefined);
        console.log("[OwnerBot] Removed a leftover webhook so /hisobot can be read");
      }
      if (data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          offset = Math.max(offset, update.update_id + 1);
          const chat = update.message?.chat;
          if (chat?.type !== "private" || typeof chat.id !== "number") continue;
          rememberChat(String(chat.id));
          const text = update.message?.text || "";
          if (!looksLikeReportCommand(text)) continue;
          if (wantsReport(text)) {
            const report = await buildReport().catch(() => "");
            await sendOwnerMessage(report || "Hisobotni tuzishda xatolik bo‘ldi.");
          } else {
            await sendOwnerMessage([
              "👋 Salom! Bu Zumio hisobot boti.",
              "",
              "Buyruqlar:",
              "/hisobot — kunlik hisobotni hoziroq ko‘rish",
            ].join("\n"));
          }
        }
      }
    } catch {
      /* try again on the next tick */
    }
    schedule(3_000);
  };

  function schedule(ms: number): void {
    if (!pollingStarted) return;
    pollTimer = setTimeout(() => void tick(), ms);
  }

  console.log("[OwnerBot] Listening for /hisobot");
  void tick();
}

export function stopOwnerBotPolling(): void {
  pollingStarted = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}
