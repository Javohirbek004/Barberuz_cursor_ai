/**
 * Two owner messages about a barber's signup:
 *
 *  • "ready" — the barber finished the setup pages, so the account can be used.
 *    Sent the moment onboarding completes, once per account.
 *  • "still unfinished" — the account was created more than a day ago and the
 *    setup pages are still empty. Sent once, so the owner can call and help
 *    instead of discovering the loss weeks later.
 *
 * A marker row per account keeps both from repeating after a restart. They live
 * in their own table, so nothing is added to the barber's own record.
 */

import { db, usersTable } from "@workspace/db";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { notifyOwner } from "./owner-notify";
import { newBarberText, unfinishedSignupText } from "./owner-report";

let ensured = false;

async function ensureTable(): Promise<void> {
  if (ensured) return;
  ensured = true;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "owner_signup_flags" (
        "user_id" uuid PRIMARY KEY,
        "ready_notified_at" timestamptz,
        "pending_notified_at" timestamptz
      )
    `);
  } catch (err) {
    ensured = false;
    console.warn("[OwnerSignups] table ensure failed:", (err as Error).message);
  }
}

/**
 * Called when a barber saves their setup with onboarding done. The caller only
 * reaches this on the false → true step, so a later profile save stays quiet.
 */
export async function notifyBarberReady(input: {
  id: string;
  name: string;
  phone?: string | null;
}): Promise<void> {
  await ensureTable();
  try {
    const inserted = await db.execute<{ user_id: string }>(sql`
      INSERT INTO "owner_signup_flags" ("user_id", "ready_notified_at")
      VALUES (${input.id}, now())
      ON CONFLICT ("user_id") DO UPDATE
        SET "ready_notified_at" = now()
        WHERE "owner_signup_flags"."ready_notified_at" IS NULL
      RETURNING "user_id"
    `);
    const rows = (inserted as unknown as { rows?: Array<{ user_id: string }> }).rows ?? [];
    // No row back means this account was already announced as ready.
    if (rows.length === 0) return;
    notifyOwner(await newBarberText({ name: input.name, phone: input.phone }));
  } catch (err) {
    console.warn("[OwnerSignups] ready notice failed:", (err as Error).message);
  }
}

/** Runs on the minute cycle; sends at most one reminder per unfinished account. */
export async function checkUnfinishedSignups(): Promise<void> {
  await ensureTable();
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  try {
    const rows = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        phone: usersTable.phone,
        telegramId: usersTable.telegramId,
        createdAt: usersTable.createdAt,
      })
      .from(usersTable)
      .where(and(
        eq(usersTable.role, "barber"),
        eq(usersTable.onboardingCompleted, false),
        isNull(usersTable.deletedAt),
        lt(usersTable.createdAt, cutoff),
        sql`NOT EXISTS (
          SELECT 1 FROM "owner_signup_flags" f
          WHERE f."user_id" = ${usersTable.id} AND f."pending_notified_at" IS NOT NULL
        )`,
      ))
      .limit(20);

    for (const row of rows) {
      const flagged = await db.execute<{ user_id: string }>(sql`
        INSERT INTO "owner_signup_flags" ("user_id", "pending_notified_at")
        VALUES (${row.id}, now())
        ON CONFLICT ("user_id") DO UPDATE
          SET "pending_notified_at" = now()
          WHERE "owner_signup_flags"."pending_notified_at" IS NULL
        RETURNING "user_id"
      `);
      const marked = ((flagged as unknown as { rows?: unknown[] }).rows ?? []).length > 0;
      if (!marked) continue;
      notifyOwner(unfinishedSignupText({
        name: row.name,
        phone: row.phone,
        telegramLinked: Boolean(row.telegramId),
        createdAt: row.createdAt,
      }));
    }
  } catch (err) {
    console.warn("[OwnerSignups] unfinished check failed:", (err as Error).message);
  }
}
