import { existsSync, readFileSync } from "fs";
import dns from "node:dns";
import path from "path";
import { fileURLToPath } from "url";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import * as schema from "./schema";
import { BOOTSTRAP_SCHEMA_SQL } from "./bootstrap-sql";
import { candidateDatabaseUrls, describeDbHost } from "./connection-url";

dns.setDefaultResultOrder("ipv4first");

const { Pool } = pg;
const here = path.dirname(fileURLToPath(import.meta.url));

const useLocalDb =
  process.env.USE_LOCAL_DB === "1" ||
  process.env.USE_LOCAL_DB === "true" ||
  !process.env.DATABASE_URL;

function postgresPoolConfig(rawUrl: string) {
  const parsed = new URL(rawUrl);
  const needsSsl =
    /supabase\.(co|com)/i.test(rawUrl) ||
    parsed.searchParams.get("sslmode") === "require" ||
    parsed.searchParams.get("sslmode") === "verify-full";
  parsed.searchParams.set("sslmode", "require");
  parsed.searchParams.set("uselibpqcompat", "true");
  return {
    connectionString: parsed.toString(),
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    max: 8,
    connectionTimeoutMillis: 8000,
  };
}

async function openPostgresPool(rawUrl: string) {
  const candidates = candidateDatabaseUrls(rawUrl);
  let lastErr: unknown;
  for (const url of candidates) {
    const pool = new Pool(postgresPoolConfig(url));
    try {
      await pool.query("select 1");
      console.log("[db] Connected via", describeDbHost(url));
      return pool;
    } catch (err) {
      lastErr = err;
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[db] Connect failed:", describeDbHost(url), detail);
      await pool.end().catch(() => undefined);
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Could not reach Postgres. Use the Session pooler URL from Supabase.");
}

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((chunk) =>
      chunk
        .split("\n")
        .map((line) => line.replace(/--.*$/, "").trimEnd())
        .join("\n")
        .trim(),
    )
    .filter((statement) => statement.length > 0);
}

function loadBootstrapSql(): string {
  const candidates = [
    path.join(here, "local-schema.sql"),
    path.join(path.dirname(fileURLToPath(import.meta.url)), "local-schema.sql"),
    path.resolve(process.cwd(), "lib/db/src/local-schema.sql"),
  ];
  for (const sqlPath of candidates) {
    if (existsSync(sqlPath)) return readFileSync(sqlPath, "utf8");
  }
  return BOOTSTRAP_SCHEMA_SQL;
}

async function applyBootstrapSchema(
  exec: (sql: string) => Promise<unknown>,
  _label: string,
) {
  const statements = [
    `CREATE EXTENSION IF NOT EXISTS pgcrypto`,
    ...splitSqlStatements(loadBootstrapSql()),
  ];
  for (const statement of statements) {
    try {
      await exec(statement);
    } catch (err) {
      console.error("[db] Schema bootstrap failed:", statement, err);
    }
  }
  console.log("[db] Schema bootstrap applied");
}

/**
 * Additive, idempotent schema upgrades that must exist before the app serves requests.
 * Each statement uses IF NOT EXISTS, so running it on every start is safe.
 */
const ENSURE_SCHEMA_SQL = [
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "buffer_time" integer DEFAULT 10 NOT NULL`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "client_confirmed" boolean DEFAULT true NOT NULL`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "client_telegram_id" text`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "client_lang" text DEFAULT 'uz' NOT NULL`,
  `ALTER TABLE "clients" ADD COLUMN IF NOT EXISTS "telegram_username" text`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "reminded_24h" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "reminded_1h" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "reminded_followup" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "barber_notice_message_id" text`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "qr_cta" text`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "qr_logo" text`,
  `ALTER TABLE "slug_redirects" ADD COLUMN IF NOT EXISTS "new_slug" text`,
  `ALTER TABLE "slug_redirects" ADD COLUMN IF NOT EXISTS "expires_at" timestamptz`,
  `CREATE TABLE IF NOT EXISTS "qr_scans" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "barber_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "created_at" timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "qr_scans_barber_id_idx" ON "qr_scans" ("barber_id")`,
  `CREATE INDEX IF NOT EXISTS "qr_scans_created_at_idx" ON "qr_scans" ("created_at")`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notif_client_evening" boolean DEFAULT true NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notif_client_quick" boolean DEFAULT true NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "client_cancel_limit_min" integer DEFAULT 60 NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notif_client_auto_cancel" boolean DEFAULT true NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "session_epoch" integer DEFAULT 0 NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "quick_login" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bot_notice_count" integer DEFAULT 0 NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bot_entry_button" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "signed_out" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "morning_digest_on" text`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "morning_sample_sent" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bot_phone" text`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "page_name" text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "users_bot_phone_unique_idx" ON "users" ("bot_phone") WHERE "deleted_at" IS NULL AND "bot_phone" IS NOT NULL AND btrim("bot_phone") <> ''`,
  // Accounts that already exist keep their public page. New ones stay hidden until setup finishes.
  `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'onboarding_completed'
  ) THEN
    ALTER TABLE "users" ADD COLUMN "onboarding_completed" boolean;
    UPDATE "users" SET "onboarding_completed" = true WHERE "onboarding_completed" IS NULL;
    ALTER TABLE "users" ALTER COLUMN "onboarding_completed" SET DEFAULT false;
    ALTER TABLE "users" ALTER COLUMN "onboarding_completed" SET NOT NULL;
  END IF;
END $$`,
  `UPDATE "users" SET "phone" = NULL WHERE "phone" IS NOT NULL AND btrim("phone") = ''`,
  `UPDATE "users" SET "telegram_id" = NULL WHERE "telegram_id" IS NOT NULL AND btrim("telegram_id") = ''`,
  `UPDATE "users" AS u SET "phone" = NULL WHERE u."id" IN (
    SELECT id FROM (
      SELECT "id", row_number() OVER (
        PARTITION BY "phone"
        ORDER BY ("telegram_verified" IS TRUE) DESC, "created_at" ASC, "id" ASC
      ) AS n
      FROM "users"
      WHERE "deleted_at" IS NULL AND "phone" IS NOT NULL AND btrim("phone") <> ''
    ) ranked
    WHERE ranked.n > 1
  )`,
  `UPDATE "users" AS u SET "telegram_id" = NULL WHERE u."id" IN (
    SELECT id FROM (
      SELECT "id", row_number() OVER (
        PARTITION BY "telegram_id"
        ORDER BY ("telegram_verified" IS TRUE) DESC, "created_at" ASC, "id" ASC
      ) AS n
      FROM "users"
      WHERE "deleted_at" IS NULL AND "telegram_id" IS NOT NULL AND btrim("telegram_id") <> ''
    ) ranked
    WHERE ranked.n > 1
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "users_phone_unique_idx" ON "users" ("phone") WHERE "deleted_at" IS NULL AND "phone" IS NOT NULL AND btrim("phone") <> ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "users_telegram_id_unique_idx" ON "users" ("telegram_id") WHERE "deleted_at" IS NULL AND "telegram_id" IS NOT NULL AND btrim("telegram_id") <> ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "users_username_lower_idx" ON "users" (lower("username"))`,
  `CREATE TABLE IF NOT EXISTS "login_devices" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "device_key" text NOT NULL,
    "label" text NOT NULL,
    "ip" text,
    "last_seen" timestamptz NOT NULL DEFAULT now(),
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "revoked_at" timestamptz
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "login_devices_user_key_idx" ON "login_devices" ("user_id", "device_key")`,
  `CREATE INDEX IF NOT EXISTS "login_devices_user_id_idx" ON "login_devices" ("user_id")`,
  `CREATE TABLE IF NOT EXISTS "pending_registrations" (
    "id" uuid PRIMARY KEY,
    "name" text NOT NULL,
    "brand_name" text,
    "username" text NOT NULL,
    "password_hash" text NOT NULL,
    "mode" text NOT NULL DEFAULT 'solo',
    "lang" text NOT NULL DEFAULT 'uz',
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "expires_at" timestamptz NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "pending_registrations_username_key" ON "pending_registrations" ("username")`,
  `ALTER TABLE "pending_registrations" ADD COLUMN IF NOT EXISTS "telegram_chat_id" text`,
  `CREATE INDEX IF NOT EXISTS "pending_registrations_chat_idx" ON "pending_registrations" ("telegram_chat_id")`,
  `CREATE TABLE IF NOT EXISTS "phone_update_intents" (
    "telegram_id" text PRIMARY KEY,
    "barber_slug" text,
    "phone" text,
    "pending" boolean NOT NULL DEFAULT true,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now()
  )`,
];

async function createDb() {
  if (!useLocalDb) {
    const pool = await openPostgresPool(process.env.DATABASE_URL!);
    await applyBootstrapSchema((sql) => pool.query(sql), "Postgres");
    for (const statement of ENSURE_SCHEMA_SQL) {
      try {
        await pool.query(statement);
      } catch (err) {
        console.error("[db] Schema upgrade failed:", statement, err);
      }
    }
    return { pool, db: drizzlePg(pool, { schema }) };
  }

  const dataDir = path.resolve(here, "../.pglite-data");
  const client = new PGlite(dataDir);
  await client.waitReady;
  await applyBootstrapSchema((sql) => client.exec(sql), "PGlite");
  for (const statement of ENSURE_SCHEMA_SQL) {
    try {
      await client.exec(statement);
    } catch (err) {
      console.error("[db] Local schema upgrade failed:", statement, err);
    }
  }
  console.log("[db] Local PGlite database ready (Supabase not connected yet)");
  return { pool: undefined, db: drizzlePglite(client, { schema }) };
}

const started = await createDb();

export const pool = started.pool;
export const db = started.db;

export * from "./schema";
