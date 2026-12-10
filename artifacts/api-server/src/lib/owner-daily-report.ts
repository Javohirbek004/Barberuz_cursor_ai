/**
 * When the owner messages go out.
 *
 * Evening report — once per Tashkent day at 21:00, on the same 60-second cycle as
 * the barber reminders, so nothing extra has to be scheduled.
 *
 * Urgent warnings — checked on the same cycle:
 *  • the database passed 80% of its plan
 *  • the client bot is not answering
 *  • the server started again after an unexpected stop
 */

import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { notifyOwner, sendOwnerMessage } from "./owner-notify";
import { botStoppedText, dailyReportText, databaseWarningText, restartText, SUPABASE_LIMIT_MB } from "./owner-report";
import { todayInTashkent } from "./owner-metrics";
import { isBotConfigured, refreshBotIdentity } from "./telegram-bot";
import { checkUnfinishedSignups } from "./owner-signups";

const REPORT_MINUTE = 21 * 60; // 21:00 in Tashkent
const REPORT_TOLERANCE_MIN = 60; // still send if the cycle was late

const sentReportDays = new Set<string>();
const reportAttempts = new Map<string, number>();

function tashkentNow(): { dateStr: string; minutes: number } {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return {
    dateStr: now.toISOString().slice(0, 10),
    minutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
  };
}

/**
 * The day of the last evening report, kept in the database. Memory alone is not
 * enough: a restart at 21:40 would otherwise send the same report a second time.
 */
async function lastReportDay(): Promise<string> {
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "owner_report_state" (
        "id" integer PRIMARY KEY,
        "last_report_day" text
      )
    `);
    const result = await db.execute<{ last_report_day: string | null }>(sql`
      SELECT "last_report_day" FROM "owner_report_state" WHERE "id" = 1
    `);
    const row = (result as unknown as { rows?: Array<{ last_report_day: string | null }> }).rows?.[0];
    return row?.last_report_day || "";
  } catch {
    return "";
  }
}

async function rememberReportDay(day: string): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO "owner_report_state" ("id", "last_report_day") VALUES (1, ${day})
      ON CONFLICT ("id") DO UPDATE SET "last_report_day" = ${day}
    `);
  } catch {
    /* the in-memory guard still works */
  }
}

export async function sendOwnerDailyReport(force = false): Promise<void> {
  const { dateStr, minutes } = tashkentNow();
  if (!force) {
    if (minutes < REPORT_MINUTE) return;
    if (minutes > REPORT_MINUTE + REPORT_TOLERANCE_MIN) return;
    if (sentReportDays.has(dateStr)) return;
    if (await lastReportDay() === dateStr) return;
    // Keep trying inside the window, but not every single minute if Telegram refuses.
    if ((reportAttempts.get(dateStr) ?? 0) >= 5) return;
  }

  const text = await dailyReportText(dateStr);
  const sent = await sendAndReport(text);
  if (sent && !force) {
    sentReportDays.add(dateStr);
    if (sentReportDays.size > 7) {
      const oldest = [...sentReportDays][0];
      if (oldest) sentReportDays.delete(oldest);
    }
    await rememberReportDay(dateStr);
  } else if (!force) {
    reportAttempts.set(dateStr, (reportAttempts.get(dateStr) ?? 0) + 1);
  }
}

async function sendAndReport(text: string): Promise<boolean> {
  if (!text.trim()) return false;
  return sendOwnerMessage(text);
}

// ── Database size warning (once per day, at 80%) ──────────────

let warnedSizeDay = "";

async function checkDatabaseSize(): Promise<void> {
  if (!Number.isFinite(SUPABASE_LIMIT_MB) || SUPABASE_LIMIT_MB <= 0) return;
  const day = todayInTashkent();
  if (warnedSizeDay === day) return;
  try {
    const result = await db.execute<{ size_bytes: string | number }>(sql`
      SELECT pg_database_size(current_database()) AS size_bytes
    `);
    const row = (result as unknown as { rows?: Array<Record<string, unknown>> }).rows?.[0];
    const sizeMb = Math.round(Number(row?.size_bytes ?? 0) / (1024 * 1024));
    if (sizeMb <= 0) return;
    if (sizeMb >= SUPABASE_LIMIT_MB * 0.8) {
      const sent = await sendOwnerMessage(databaseWarningText(sizeMb));
      if (sent) warnedSizeDay = day;
    }
  } catch {
    /* a failed size check must not spam the owner */
  }
}

// ── Client bot health (checked a few times an hour) ───────────

let botWarningAt = 0;
let missingTokenWarnDay = "";
const BOT_CHECK_GAP_MS = 30 * 60 * 1000;

async function checkClientBot(): Promise<void> {
  if (!isBotConfigured()) {
    // A missing token is a setup problem, not a fresh incident every 30 minutes.
    const day = todayInTashkent();
    if (missingTokenWarnDay === day) return;
    const sent = await sendOwnerMessage(botStoppedText("Bot kaliti serverda topilmadi"));
    if (sent) missingTokenWarnDay = day;
    return;
  }
  if (Date.now() - botWarningAt < BOT_CHECK_GAP_MS) return;
  try {
    const username = await refreshBotIdentity();
    if (!username) {
      botWarningAt = Date.now();
      notifyOwner(botStoppedText("Telegram bot nomini qaytarmadi"));
    }
  } catch {
    botWarningAt = Date.now();
    notifyOwner(botStoppedText("Telegram bilan aloqa uzildi"));
  }
}

export async function runOwnerChecks(): Promise<void> {
  await touchHeartbeat();
  await sendOwnerDailyReport();
  await checkDatabaseSize();
  await checkClientBot();
  await checkUnfinishedSignups();
}

// ── Server restart notice ─────────────────────────────────────

/**
 * Tells a real crash from a normal deploy.
 *
 * Railway does not reliably deliver SIGTERM to the app behind pnpm, so the app
 * cannot always mark a planned stop. Instead it leaves a heartbeat every minute:
 *  • the heartbeat is fresh (a minute or two old) → the container was replaced or
 *    restarted quickly, which is a normal deploy, so stay quiet
 *  • the heartbeat is old (ten minutes or more) → the app really was down, warn
 *  • no row at all → first start ever, nothing to warn about
 * A crash loop also stays quiet, because each restart leaves a fresh heartbeat.
 */
export async function announceUnexpectedRestart(): Promise<void> {
  const DOWN_LONG_ENOUGH_MS = 10 * 60 * 1000;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "owner_runtime_state" (
        "id" integer PRIMARY KEY,
        "clean_stop" boolean NOT NULL DEFAULT false,
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "heartbeat_at" timestamptz
      )
    `);
    await db.execute(sql`
      ALTER TABLE "owner_runtime_state" ADD COLUMN IF NOT EXISTS "heartbeat_at" timestamptz
    `);
    const result = await db.execute<{ clean_stop: unknown; heartbeat_at: string | null }>(sql`
      SELECT "clean_stop", "heartbeat_at" FROM "owner_runtime_state" WHERE "id" = 1
    `);
    const row = (result as unknown as { rows?: Array<{ clean_stop: unknown; heartbeat_at: string | null }> }).rows?.[0];
    const cleanValue = row?.clean_stop;
    const clean = cleanValue === true || cleanValue === "t" || cleanValue === 1 || cleanValue === "true";
    const lastBeat = row?.heartbeat_at ? new Date(row.heartbeat_at).getTime() : 0;
    const wasDownLong = row != null && !clean && lastBeat > 0 && Date.now() - lastBeat > DOWN_LONG_ENOUGH_MS;

    if (wasDownLong) notifyOwner(restartText());

    await db.execute(sql`
      INSERT INTO "owner_runtime_state" ("id", "clean_stop", "started_at", "heartbeat_at")
      VALUES (1, false, now(), now())
      ON CONFLICT ("id") DO UPDATE
        SET "clean_stop" = false, "started_at" = now(), "heartbeat_at" = now()
    `);
  } catch {
    /* the notice is useful, not essential */
  }
}

/** Called every minute by the reminder cycle; proves the app is alive. */
export async function touchHeartbeat(): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE "owner_runtime_state" SET "heartbeat_at" = now() WHERE "id" = 1
    `);
  } catch {
    /* nothing to do */
  }
}

/** Called on the way down so the next start is not treated as a crash. */
export async function markCleanStop(): Promise<void> {
  try {
    await db.execute(sql`UPDATE "owner_runtime_state" SET "clean_stop" = true WHERE "id" = 1`);
  } catch {
    /* nothing to do */
  }
}
