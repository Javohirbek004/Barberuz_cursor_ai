import { Router } from "express";
import { randomBytes } from "crypto";
import { db, usersTable } from "@workspace/db";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { makePasswordHash, verifyPassword, generateToken, authenticate, getUser, secretsEqual, readAppEntry } from "../lib/auth";
import { clearSignedOut, markSignedOut } from "../lib/session-epoch";
import { clearRateLimit, clientIp, consumeRateLimit } from "../lib/rate-limit";
import { getTelegramLoginResult, storeLoginToken } from "../lib/telegram-bot";
import { getLivePendingRegistration, openAccountFromPending, savePendingRegistration } from "../lib/pending-registration";
import { lookupNameSlug } from "../lib/public-slug";
import { signupSlug } from "../lib/signup-name";
import { getTelegramBotUsername } from "../lib/telegram-token";
import { notifyOwner } from "../lib/owner-notify";
import { newBarberText } from "../lib/owner-report";

const router = Router();

function formatUser(user: typeof usersTable.$inferSelect) {
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    brandName: user.brandName,
    mode: user.mode,
    lang: user.lang,
    telegramVerified: user.telegramVerified,
    telegramId: user.telegramId,
    onboardingCompleted: user.onboardingCompleted === true,
    createdAt: user.createdAt,
  };
}

function loginKey(value: string): string {
  return signupSlug(value).replace(/_/g, "");
}

async function findLoginCandidates(identifier: string) {
  const raw = identifier.trim().toLowerCase();
  const slug = signupSlug(identifier);
  const hyphen = slug.replace(/_/g, "-");
  const compact = loginKey(identifier);
  const keys = [...new Set([raw, slug, hyphen].filter((value) => value.length > 0))];
  const filters = keys.map((key) => sql`lower(${usersTable.username}) = ${key}`);
  if (raw) {
    filters.push(sql`lower(${usersTable.name}) = ${raw}`);
    filters.push(sql`lower(coalesce(${usersTable.brandName}, '')) = ${raw}`);
  }
  if (compact) {
    // Match name, brand, or page address even when spaces or dashes differ.
    filters.push(sql`regexp_replace(lower(${usersTable.username}), '[^a-z0-9]+', '', 'g') = ${compact}`);
    filters.push(sql`regexp_replace(lower(${usersTable.name}), '[^a-z0-9]+', '', 'g') = ${compact}`);
    filters.push(sql`regexp_replace(lower(coalesce(${usersTable.brandName}, '')), '[^a-z0-9]+', '', 'g') = ${compact}`);
  }
  if (!filters.length) return [];

  const rows = await db.select().from(usersTable).where(or(...filters)).limit(20);
  const exact = rows.filter((user) => keys.includes(user.username.toLowerCase()));
  const byIdentity = rows.filter((user) => {
    if (exact.includes(user)) return false;
    return loginKey(user.name) === compact
      || loginKey(user.brandName || "") === compact
      || loginKey(user.username) === compact;
  });
  return [...exact, ...byIdentity];
}

router.get("/name-check", async (req, res) => {
  try {
    if (!consumeRateLimit(`name-check:${clientIp(req)}`, 40, 60 * 1000)) {
      res.status(429).json({ error: "too_many" });
      return;
    }
    const name = String(req.query.name || "");
    const result = await lookupNameSlug(name);
    res.json(result);
  } catch (err) {
    console.error("[Auth] name-check error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

router.post("/register", async (req, res) => {
  try {
    if (!consumeRateLimit(`register:${clientIp(req)}`, 8, 60 * 60 * 1000)) {
      res.status(429).json({ error: "too_many", message: "Ko'p urinish. Biroz kuting." });
      return;
    }
    const { name, username: providedUsername, brandName, password, mode, lang } = req.body;
    if (!name || !password || !mode || typeof name !== "string" || typeof password !== "string") {
      res.status(400).json({ error: "validation", message: "Missing required fields" });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: "validation", message: "Password must be at least 6 characters" });
      return;
    }
    const cleanName = name.trim();
    const nameCheck = await lookupNameSlug(cleanName);
    if (nameCheck.status === "taken") {
      res.status(409).json({ error: "name_taken", suggestions: nameCheck.suggestions });
      return;
    }
    if (nameCheck.status !== "free") {
      res.status(400).json({ error: "validation", message: "name" });
      return;
    }
    // The public address comes from the shop name, then the barber's name.
    // A name the client sends is ignored so the first link stays readable.
    // The account opens now. Telegram can be linked later from the profile.
    void providedUsername;
    const pending = await savePendingRegistration({
      name: cleanName,
      brandName: brandName || null,
      passwordHash: await makePasswordHash(password),
      mode: mode === "team" ? "team" : "solo",
      lang: lang === "ru" ? "ru" : "uz",
    });
    const user = await openAccountFromPending(pending);
    void newBarberText({ name: user.name, phone: user.phone })
      .then((text) => notifyOwner(text))
      .catch(() => {});
    const token = generateToken(user.id, 7 * 24 * 60 * 60, user.sessionEpoch ?? 0);
    res.status(201).json({
      user: formatUser(user),
      token,
      telegramVerified: false,
    });
  } catch (err) {
    console.error("Register error:", err);
    res.status(500).json({ error: "server_error", message: "Internal server error" });
  }
});

router.post("/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password || typeof password !== "string") {
      res.status(400).json({ error: "validation", message: "Missing credentials" });
      return;
    }
    const ip = clientIp(req);
    const ident = signupSlug(String(username)).slice(0, 80) || String(username).trim().toLowerCase().slice(0, 80);
    if (!consumeRateLimit(`login:ip:${ip}`, 25, 15 * 60 * 1000)
      || !consumeRateLimit(`login:id:${ip}:${ident}`, 5, 15 * 60 * 1000)) {
      res.status(429).json({ error: "too_many", message: "Ko'p urinish. Biroz kuting." });
      return;
    }
    const candidates = await findLoginCandidates(String(username));
    let user: (typeof candidates)[number] | undefined;
    let check: { ok: boolean; needsUpgrade: boolean } | undefined;
    for (const candidate of candidates) {
      const result = await verifyPassword(password, candidate.passwordHash);
      if (!result.ok) continue;
      user = candidate;
      check = result;
      break;
    }
    if (!user || !check) {
      res.status(401).json({
        error: candidates.length ? "INVALID_PASSWORD" : "USER_NOT_FOUND",
        message: candidates.length ? "Invalid password" : "User not found",
      });
      return;
    }
    clearRateLimit(`login:id:${ip}:${ident}`);

    // Accounts saved in the old fast format are quietly re-saved with the strong one.
    await clearSignedOut(user.id);
    if (check.needsUpgrade) {
      await db.update(usersTable)
        .set({ passwordHash: await makePasswordHash(password) })
        .where(eq(usersTable.id, user.id));
    }

    const token = generateToken(user.id, 7 * 24 * 60 * 60, user.sessionEpoch ?? 0);
    res.json({
      user: formatUser(user),
      token,
      telegramVerified: user.telegramVerified,
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "server_error", message: "Internal server error" });
  }
});

router.post("/logout", authenticate, async (req, res) => {
  try {
    await markSignedOut(getUser(req).id);
    res.json({ success: true, message: "Logged out" });
  } catch (err) {
    console.error("[Auth] logout error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

/** The confirmation button opens this. The stay lasts until the person logs out. */
const ENTRY_STAY_SEC = 10 * 365 * 24 * 60 * 60;

router.post("/entry", async (req, res) => {
  try {
    if (!consumeRateLimit(`entry:${clientIp(req)}`, 20, 10 * 60 * 1000)) {
      res.status(429).json({ error: "too_many", message: "Ko'p urinish. Biroz kuting." });
      return;
    }
    const raw = typeof req.body?.entry === "string" ? req.body.entry : "";
    const userId = readAppEntry(raw);
    if (!userId) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const [user] = await db
      .select()
      .from(usersTable)
      .where(and(eq(usersTable.id, userId), isNull(usersTable.deletedAt)))
      .limit(1);
    if (!user) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const respectSignOut = req.body?.respectSignOut === true;
    if (respectSignOut && user.signedOut) {
      res.status(401).json({ error: "signed_out" });
      return;
    }
    if (user.signedOut) await clearSignedOut(user.id);
    const token = generateToken(user.id, ENTRY_STAY_SEC, user.sessionEpoch ?? 0);
    res.json({ token, user: formatUser(user) });
  } catch (err) {
    console.error("[Auth] entry error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

router.get("/me", authenticate, async (req, res) => {
  const user = getUser(req);
  res.json(formatUser(user));
});

router.get("/telegram-status/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    if (user) {
      res.json({ verified: user.telegramVerified });
      return;
    }
    const pending = await getLivePendingRegistration(userId);
    if (pending) {
      res.json({ verified: false });
      return;
    }
    res.status(404).json({ error: "not_found", message: "User not found" });
  } catch (err) {
    res.status(500).json({ error: "server_error" });
  }
});

/**
 * GET /api/auth/telegram-login-status/:code
 * Frontend polls this every 2s after opening the Telegram bot login link.
 * Returns { ready: true, token, user } when confirmed, or { ready: false }.
 */
router.get("/telegram-login-status/:code", async (req, res) => {
  try {
    const { code } = req.params;
    if (!code || code.length < 8) {
      res.status(400).json({ ready: false, error: "Invalid code" });
      return;
    }

    const result = getTelegramLoginResult(code);
    if (!result) {
      res.json({ ready: false });
      return;
    }

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, result.userId)).limit(1);
    if (!user) {
      res.json({ ready: false });
      return;
    }

    res.json({ ready: true, token: result.token, user: formatUser(user) });
  } catch (err) {
    console.error("Telegram login status error:", err);
    res.status(500).json({ ready: false, error: "server_error" });
  }
});

/**
 * POST /api/auth/telegram-token
 * Backend generates a short-lived auth token for a given telegram_user_id.
 * Used by the bot to get a fresh authToken after verifying identity.
 */
router.post("/telegram-token", async (req, res) => {
  try {
    const expectedSecret = process.env.TELEGRAM_BOT_SECRET?.trim();
    const secret = typeof req.body?.secret === "string" ? req.body.secret : "";
    if (!expectedSecret || !secretsEqual(secret, expectedSecret)) {
      res.status(403).json({ error: "forbidden", message: "Invalid secret" });
      return;
    }
    const { telegram_user_id } = req.body;
    if (!telegram_user_id) {
      res.status(400).json({ error: "validation", message: "telegram_user_id required" });
      return;
    }
    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.telegramId, String(telegram_user_id)))
      .limit(1);
    if (!user) {
      res.status(404).json({ error: "not_found", message: "No user linked to this Telegram ID" });
      return;
    }
    const expiresIn = 10 * 60; // 10 minutes in seconds
    const authToken = generateToken(user.id, expiresIn, user.sessionEpoch ?? 0);
    console.log(`[Auth] telegram-token issued: userId=${user.id} tgId=${telegram_user_id}`);
    res.json({ authToken, expiresIn });
  } catch (err) {
    console.error("[Auth] telegram-token error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

/**
 * POST /api/auth/generate-login-link  (requires auth)
 * Generates a secure deep-link token for Telegram login.
 * Frontend calls this to get a one-time login URL.
 */
router.post("/generate-login-link", authenticate, async (req, res) => {
  try {
    const user = getUser(req);
    const botUsername = getTelegramBotUsername();
    const secureToken = randomBytes(16).toString("hex");
    storeLoginToken(secureToken, user.id, 5 * 60 * 1000); // 5 minutes
    const deepLink = `tg://resolve?domain=${botUsername}&start=login_${secureToken}`;
    console.log(`[Auth] login-link generated: userId=${user.id} token=${secureToken.slice(0, 8)}...`);
    res.json({ deepLink, expiresIn: 300 });
  } catch (err) {
    console.error("[Auth] generate-login-link error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

router.post("/telegram-verify", async (req, res) => {
  try {
    const { userId, telegramId, telegramUsername, secret } = req.body;
    const expectedSecret = process.env.TELEGRAM_BOT_SECRET?.trim();
    if (!expectedSecret || typeof secret !== "string" || !secretsEqual(secret, expectedSecret)) {
      res.status(403).json({ error: "forbidden", message: "Invalid secret" });
      return;
    }
    await db.update(usersTable)
      .set({ telegramVerified: true, telegramId, telegramUsername: telegramUsername || null })
      .where(eq(usersTable.id, userId));
    res.json({ success: true, message: "Telegram verified" });
  } catch (err) {
    res.status(500).json({ error: "server_error" });
  }
});

export default router;
