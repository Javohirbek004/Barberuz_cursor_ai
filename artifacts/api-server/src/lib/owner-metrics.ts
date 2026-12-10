/**
 * Small counters behind the owner report: reminders sent, blocked chats, and
 * errors. They are kept in the database, so a restart does not wipe today's
 * numbers and yesterday's row can still be read.
 */

import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

let ensured = false;

async function ensureTable(): Promise<void> {
  if (ensured) return;
  ensured = true;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "owner_daily_metrics" (
        "day" text PRIMARY KEY,
        "reminders" integer NOT NULL DEFAULT 0,
        "blocked" integer NOT NULL DEFAULT 0,
        "errors" integer NOT NULL DEFAULT 0
      )
    `);
  } catch (err) {
    ensured = false;
    console.warn("[OwnerMetrics] table ensure failed:", (err as Error).message);
  }
}

function tashkentDay(): string {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function bump(column: "reminders" | "blocked" | "errors", amount = 1): Promise<void> {
  await ensureTable();
  try {
    // One upsert per statement: adding inside the statement, not read-then-write,
    // so two reminders in the same second cannot overwrite each other.
    await db.execute(sql`
      INSERT INTO "owner_daily_metrics" ("day", ${sql.raw(`"${column}"`)})
      VALUES (${tashkentDay()}, ${amount})
      ON CONFLICT ("day") DO UPDATE
        SET ${sql.raw(`"${column}"`)} = "owner_daily_metrics".${sql.raw(`"${column}"`)} + ${amount}
    `);
  } catch {
    /* counters must never break a booking or a reminder */
  }
}

// Counters are queued, so rapid reminders are added one after another instead of
// racing on the same row. A burst of errors must not build a mile-long queue and
// slow the server down, so anything past this cap is dropped.
let queue: Promise<void> = Promise.resolve();
let queued = 0;
const MAX_QUEUED = 50;

function enqueue(column: "reminders" | "blocked" | "errors"): void {
  if (queued >= MAX_QUEUED) return;
  queued++;
  queue = queue
    .then(() => bump(column))
    .catch(() => undefined)
    .finally(() => { queued = Math.max(0, queued - 1); });
}

export function recordReminderSent(): void {
  enqueue("reminders");
}

export function recordBlockedChat(): void {
  enqueue("blocked");
}

export function recordError(): void {
  enqueue("errors");
}

/** Waits for every queued counter, so a report read straight after a reminder is exact. */
export async function flushCounters(): Promise<void> {
  await queue;
}

export type DayMetrics = { reminders: number; blocked: number; errors: number };

export async function readDayMetrics(day: string): Promise<DayMetrics> {
  await ensureTable();
  try {
    const rows = await db.execute<{ reminders: number; blocked: number; errors: number }>(sql`
      SELECT "reminders", "blocked", "errors" FROM "owner_daily_metrics" WHERE "day" = ${day}
    `);
    const row = (rows as unknown as { rows?: DayMetrics[] }).rows?.[0];
    return {
      reminders: Number(row?.reminders ?? 0),
      blocked: Number(row?.blocked ?? 0),
      errors: Number(row?.errors ?? 0),
    };
  } catch {
    return { reminders: 0, blocked: 0, errors: 0 };
  }
}

/**
 * Where today's errors came from, newest section first. Only the section name is
 * kept, never the message, so nothing private lands in the report.
 */
const errorSections = new Map<string, number>();

function sectionOf(args: unknown[]): string {
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    const match = arg.match(/^\[([A-Za-z0-9 _-]+)\]/);
    if (match?.[1]) return match[1];
  }
  return "Boshqa";
}

let patched = false;

const SKIP_SECTIONS = new Set(["OwnerBot", "OwnerReport", "OwnerMetrics"]);

/**
 * Wraps console.error once, so every existing failure in the app is counted
 * without touching each call site. The owner bot's own problems are skipped,
 * otherwise a single broken bot token would report thousands of errors.
 */
export function watchConsoleErrors(): void {
  if (patched) return;
  patched = true;
  const original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      const section = sectionOf(args);
      if (!SKIP_SECTIONS.has(section)) {
        recordError();
        errorSections.set(section, (errorSections.get(section) ?? 0) + 1);
      }
      const joined = args.map((item) => (typeof item === "string" ? item : "")).join(" ");
      if (/bot was blocked|blocked by the user/i.test(joined)) recordBlockedChat();
    } catch {
      /* never let counting break logging */
    }
    original(...args);
  };
}

export function topErrorSections(limit = 3): Array<{ section: string; count: number }> {
  return [...errorSections.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([section, count]) => ({ section, count }));
}

export function todayInTashkent(): string {
  return tashkentDay();
}

export function tashkentDayOffset(days: number): string {
  return new Date(Date.now() + 5 * 60 * 60 * 1000 + days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}
