/**
 * Builds the texts the owner receives through the personal report bot.
 *
 * Three shapes only:
 *  1. a new barber joined
 *  2. the evening report
 *  3. an urgent warning
 *
 * Nothing here talks to Telegram; owner-notify.ts does that. Keeping the texts
 * separate makes them easy to read and to test.
 */

import { db, usersTable, bookingsTable, clientsTable } from "@workspace/db";
import { and, count, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { isBotConfigured, refreshBotIdentity } from "./telegram-bot";
import { readDayMetrics, tashkentDayOffset, todayInTashkent, topErrorSections, flushCounters } from "./owner-metrics";

const SUPABASE_LIMIT_MB = Number(process.env.SUPABASE_LIMIT_MB || 500);
const SUPABASE_EGRESS_LIMIT_GB = Number(process.env.SUPABASE_EGRESS_LIMIT_GB || 5);

function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function num(value: unknown): number {
  return Number(value ?? 0) || 0;
}

function uzDate(iso: string): string {
  const [year, month, day] = iso.split("-");
  if (!year || !month || !day) return iso;
  return `${day}.${month}.${year}`;
}

function uzStamp(): string {
  return new Date().toLocaleString("uz-UZ", {
    timeZone: "Asia/Tashkent",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ── 1. New barber ─────────────────────────────────────────────

export async function newBarberText(input: {
  name: string;
  phone?: string | null;
}): Promise<string> {
  let total = 0;
  try {
    const [row] = await db
      .select({ total: count() })
      .from(usersTable)
      .where(and(eq(usersTable.role, "barber"), isNull(usersTable.deletedAt)));
    total = num(row?.total);
  } catch {
    /* the number is nice to have, the message still goes out */
  }
  return [
    "✂️ <b>Yangi barber tayyor!</b>",
    `👤 Ism: ${esc(input.name)}`,
    `📞 Telefon: ${input.phone ? esc(input.phone) : "ko‘rsatilmagan"}`,
    `🕒 Vaqt: ${uzStamp()}`,
    `📊 Jami barberlar: ${total} ta`,
    "",
    "Sahifalarini to‘ldirib, ilovaga kirdi. Endi mijoz qabul qilishi mumkin.",
  ].join("\n");
}

/** A signup that never finished: worth a phone call, not a celebration. */
export function unfinishedSignupText(input: {
  name: string;
  phone?: string | null;
  telegramLinked: boolean;
  createdAt: Date;
}): string {
  const days = Math.max(1, Math.floor((Date.now() - new Date(input.createdAt).getTime()) / 86400000));
  return [
    "⏳ <b>Sartarosh ro‘yxatdan o‘tdi, lekin tugatmadi</b>",
    "",
    `👤 Ism: ${esc(input.name)}`,
    `📞 Telefon: ${input.phone ? esc(input.phone) : "ko‘rsatilmagan"}`,
    `🤖 Telegram: ${input.telegramLinked ? "ulangan ✅" : "ulanmagan"}`,
    `📅 ${days} kundan beri sahifalari bo‘sh`,
    "",
    "Qo‘ng‘iroq qilib yordam bersangiz, ishlatib ketishi mumkin.",
  ].join("\n");
}

// ── Database and server health ────────────────────────────────

type DbHealth = {
  sizeMb: number | null;
  active: number | null;
  max: number | null;
  healthy: boolean;
};

async function readDbHealth(): Promise<DbHealth> {
  try {
    const result = await db.execute<{
      size_bytes: string | number;
      active: string | number;
      max_conn: string | number;
    }>(sql`
      SELECT
        pg_database_size(current_database()) AS size_bytes,
        (SELECT count(*) FROM pg_stat_activity) AS active,
        current_setting('max_connections') AS max_conn
    `);
    const row = (result as unknown as { rows?: Array<Record<string, unknown>> }).rows?.[0];
    const sizeBytes = num(row?.size_bytes);
    return {
      sizeMb: sizeBytes > 0 ? Math.round(sizeBytes / (1024 * 1024)) : null,
      active: row ? num(row.active) : null,
      max: row ? num(row.max_conn) : null,
      healthy: row != null,
    };
  } catch {
    return { sizeMb: null, active: null, max: null, healthy: false };
  }
}

function mbText(mb: number | null): string {
  return mb == null ? "aniqlanmadi" : `${mb} MB / ${SUPABASE_LIMIT_MB} MB`;
}

function uptimeText(): string {
  const seconds = Math.floor(process.uptime());
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} kun ${hours} soat`;
  if (hours > 0) return `${hours} soat ${minutes} daqiqa`;
  return `${minutes} daqiqa`;
}

function ramText(): string {
  const mb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  return `${mb} MB`;
}

/** Optional Railway/Vercel numbers. Both stay off until their keys are added. */
async function externalLimitsText(): Promise<string> {
  const parts: string[] = [];
  const railwayKey = process.env.RAILWAY_API_TOKEN?.trim();
  const vercelKey = process.env.VERCEL_API_TOKEN?.trim();
  if (railwayKey) parts.push("Railway: kalit bor, o‘lchov keyingi yangilanishda");
  if (vercelKey) parts.push("Vercel: kalit bor, o‘lchov keyingi yangilanishda");
  if (parts.length === 0) return "Kalit ulanmagan — keyin qo‘shilsa ko‘rinadi";
  return parts.join(" | ");
}

// ── 2. Evening report ─────────────────────────────────────────

export async function dailyReportText(day = todayInTashkent()): Promise<string> {
  const dayStart = new Date(`${day}T00:00:00+05:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  const safe = async <T>(run: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await run();
    } catch {
      return fallback;
    }
  };

  const newBarbers = await safe(async () => {
    const [row] = await db
      .select({ total: count() })
      .from(usersTable)
      .where(and(
        eq(usersTable.role, "barber"),
        isNull(usersTable.deletedAt),
        gte(usersTable.createdAt, dayStart),
        lte(usersTable.createdAt, dayEnd),
      ));
    return num(row?.total);
  }, 0);

  const totalBarbers = await safe(async () => {
    const [row] = await db
      .select({ total: count() })
      .from(usersTable)
      .where(and(eq(usersTable.role, "barber"), isNull(usersTable.deletedAt)));
    return num(row?.total);
  }, 0);

  const newClients = await safe(async () => {
    const [row] = await db
      .select({ total: count() })
      .from(clientsTable)
      .where(and(gte(clientsTable.createdAt, dayStart), lte(clientsTable.createdAt, dayEnd)));
    return num(row?.total);
  }, 0);

  const totalClients = await safe(async () => {
    const [row] = await db.select({ total: count() }).from(clientsTable);
    return num(row?.total);
  }, 0);

  const bookings = await safe(async () => {
    const [row] = await db
      .select({
        total: count(),
        confirmed: sql<string>`count(*) filter (where ${bookingsTable.status} in ('confirmed','completed'))`,
        cancelled: sql<string>`count(*) filter (where ${bookingsTable.status} in ('cancelled','auto_cancelled'))`,
      })
      .from(bookingsTable)
      .where(and(eq(bookingsTable.date, day), isNull(bookingsTable.deletedAt)));
    return {
      total: num(row?.total),
      confirmed: num(row?.confirmed),
      cancelled: num(row?.cancelled),
    };
  }, { total: 0, confirmed: 0, cancelled: 0 });

  await flushCounters();
  const metrics = await readDayMetrics(day);
  const yesterdayMetrics = await readDayMetrics(tashkentDayOffset(-1));
  const yesterdayDue = await safe(async () => {
    const [row] = await db
      .select({ total: count() })
      .from(bookingsTable)
      .where(and(
        eq(bookingsTable.date, tashkentDayOffset(-1)),
        inArray(bookingsTable.status, ["confirmed", "completed"]),
        isNull(bookingsTable.deletedAt),
      ));
    return num(row?.total);
  }, 0);
  // A day with no bookings needs no reminder, so an empty counter is not a fault.
  const yesterdayState = yesterdayMetrics.reminders > 0
    ? `Yuborilgan ✅ (${yesterdayMetrics.reminders} ta)`
    : yesterdayDue > 0
      ? "Muammo ⚠️ (0 ta)"
      : "Yuborilgan ✅";
  const dbHealth = await readDbHealth();

  let botName = "";
  const botUp = isBotConfigured()
    ? await safe(async () => {
      botName = await refreshBotIdentity();
      return true;
    }, false)
    : false;

  const errorSections = topErrorSections(3);
  const errorDetail = errorSections.length
    ? ` (${errorSections.map((item) => `${item.section}: ${item.count}`).join(", ")})`
    : "";

  const dbPct = dbHealth.sizeMb != null && SUPABASE_LIMIT_MB > 0
    ? Math.round((dbHealth.sizeMb / SUPABASE_LIMIT_MB) * 100)
    : null;
  const dbState = !dbHealth.healthy
    ? "Muammo ⚠️"
    : dbPct != null && dbPct >= 80
      ? "Chegaraga yaqin ⚠️"
      : "Faol ✅";

  const lines = [
    `📊 <b>Zumio — Kunlik hisobot (${uzDate(day)})</b>`,
    "",
    "<b>Biznes faolligi:</b>",
    `✂️ Yangi barberlar: ${newBarbers} ta (Jami: ${totalBarbers})`,
    `👤 Yangi mijozlar: ${newClients} ta (Jami: ${totalClients})`,
    `📅 Bugungi bronlar: ${bookings.total} ta (Tasdiqlangan: ${bookings.confirmed}, Bekor qilingan: ${bookings.cancelled})`,
    `🔔 Yuborilgan eslatmalar: ${metrics.reminders} ta`,
    "",
    "<b>Texnik holat (Tizim salomatligi):</b>",
    `🗄️ Supabase: Baza hajmi ${mbText(dbHealth.sizeMb)} | Ulanishlar: ${dbHealth.active ?? "?"} / ${dbHealth.max ?? "?"} | Holat: ${dbState}`,
    `🤖 Bot: ${botUp ? `Ishlayapti ✅${botName ? ` (@${esc(botName)})` : ""}` : "To‘xtagan ❌"} | Kechagi eslatmalar: ${yesterdayState} | Bloklaganlar: ${metrics.blocked} ta`,
    `🖥️ Server: Xotira (RAM): ${ramText()} | Uzluksiz ish vaqti: ${uptimeText()}`,
    `⚠️ Bugungi xatoliklar: ${metrics.errors} ta${errorDetail}`,
    `💳 Railway / Vercel limit: ${await externalLimitsText()}`,
  ];
  return lines.join("\n");
}

// ── 3. Urgent warnings ────────────────────────────────────────

export function restartText(): string {
  return [
    "⚠️ <b>Server qayta ishga tushdi</b>",
    "",
    "Server kutilmaganda qayta ko‘tarildi. Bron qabul qilish yana ishlayapti.",
    `🕒 ${uzStamp()}`,
  ].join("\n");
}

export function databaseWarningText(sizeMb: number): string {
  const pct = SUPABASE_LIMIT_MB > 0 ? Math.round((sizeMb / SUPABASE_LIMIT_MB) * 100) : 0;
  return [
    "⚠️ <b>Baza hajmi chegaraga yaqinlashdi</b>",
    "",
    `🗄️ Hozir: ${sizeMb} MB / ${SUPABASE_LIMIT_MB} MB (${pct}%)`,
    "",
    "Shu tezlikda davom etsa, baza to‘lib qolishi mumkin. Tarifni oshirish vaqt keldi.",
    `🕒 ${uzStamp()}`,
  ].join("\n");
}

export function botStoppedText(reason: string): string {
  return [
    "❌ <b>Mijozlar boti ishlamayapti</b>",
    "",
    `Sabab: ${esc(reason)}`,
    "",
    "Mijozlar bronni tasdiqlay olmaydi va eslatma olmaydi. Tezda tekshirish kerak.",
    `🕒 ${uzStamp()}`,
  ].join("\n");
}

export { SUPABASE_LIMIT_MB, SUPABASE_EGRESS_LIMIT_GB };
