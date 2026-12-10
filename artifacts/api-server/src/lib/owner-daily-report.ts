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
import { notifyOwner } from "./owner-notify";
import { botStoppedText, dailyReportText, databaseWarningText, restartText, SUPABASE_LIMIT_MB } from "./owner-report";
import { todayInTashkent } from "./owner-metrics";
import { isBotConfigured, refreshBotIdentity } from "./telegram-bot";

const REPORT_MINUTE = 21 * 60; // 21:00 in Tashkent
const REPORT_TOLERANCE_MIN = 60; // still send if the cycle was late

const sentReportDays = new Set<string>();

function tashkentNow(): { dateStr: string; minutes: number } {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return {
    dateStr: now.toISOString().slice(0, 10),
    minutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
  };
}

export async function sendOwnerDailyReport(force = false): Promise<void> {
  const { dateStr, minutes } = tashkentNow();
  if (!force) {
    if (minutes < REPORT_MINUTE) return;
    if (minutes > REPORT_MINUTE + REPORT_TOLERANCE_MIN) return;
    if (sentReportDays.has(dateStr)) return;
  }

  const text = await dailyReportText(dateStr);
  const sent = await sendAndReport(text);
  if (sent && !force) {
    sentReportDays.add(dateStr);
    if (sentReportDays.size > 7) {
      const oldest = [...sentReportDays][0];
      if (oldest) sentReportDays.delete(oldest);
    }
  }
}

async function sendAndReport(text: string): Promise<boolean> {
  if (!text.trim()) return false;
  notifyOwner(text);
  // notifyOwner is fire-and-forget; wait a moment so callers can log a result.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return true;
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
      warnedSizeDay = day;
      notifyOwner(databaseWarningText(sizeMb));
    }
  } catch {
    /* a failed size check must not spam the owner */
  }
}

// ── Client bot health (checked a few times an hour) ───────────

let botWarningAt = 0;
const BOT_CHECK_GAP_MS = 30 * 60 * 1000;

async function checkClientBot(): Promise<void> {
  if (Date.now() - botWarningAt < BOT_CHECK_GAP_MS) return;
  if (!isBotConfigured()) {
    botWarningAt = Date.now();
    notifyOwner(botStoppedText("Bot kaliti serverda topilmadi"));
    return;
  }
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
  await sendOwnerDailyReport();
  await checkDatabaseSize();
  await checkClientBot();
}

// ── Server restart notice ─────────────────────────────────────

/**
 * A planned Railway restart is normal, so the notice only goes out when the previous
 * stop was not graceful. The flag lives in the database, because memory is wiped.
 * A crash loop would otherwise repeat the same text, so a run that started less than
 * five minutes ago counts as the same incident and stays quiet.
 */
export async function announceUnexpectedRestart(): Promise<void> {
  const LOOP_GUARD_MS = 5 * 60 * 1000;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "owner_runtime_state" (
        "id" integer PRIMARY KEY,
        "clean_stop" boolean NOT NULL DEFAULT false,
        "started_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    const result = await db.execute<{ clean_stop: boolean; started_at: string }>(sql`
      SELECT "clean_stop", "started_at" FROM "owner_runtime_state" WHERE "id" = 1
    `);
    const row = (result as unknown as { rows?: Array<{ clean_stop: unknown; started_at: string }> }).rows?.[0];
    // Postgres may hand back a boolean as true/false, "t"/"f", or 1/0.
    const cleanValue = row?.clean_stop;
    const clean = cleanValue === true || cleanValue === "t" || cleanValue === 1 || cleanValue === "true";
    const dirty = row ? !clean : false;
    const previousStart = row?.started_at ? new Date(row.started_at).getTime() : 0;
    const sameIncident = previousStart > 0 && Date.now() - previousStart < LOOP_GUARD_MS;

    await db.execute(sql`
      INSERT INTO "owner_runtime_state" ("id", "clean_stop", "started_at")
      VALUES (1, false, now())
      ON CONFLICT ("id") DO UPDATE SET "clean_stop" = false, "started_at" = now()
    `);
    if (dirty && !sameIncident) notifyOwner(restartText());
  } catch {
    /* the notice is useful, not essential */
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
