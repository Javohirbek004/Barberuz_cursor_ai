import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { signAppEntry } from "./auth";
import { entryButtonReady } from "./barber-entry-rule";
import { publicAppUrl } from "./telegram-token";

export const BARBER_ENTRY_BUTTON = "🌐 Ilovaga kirish";

export type BarberEntryKeyboard = {
  keyboard: [[{ text: string; web_app: { url: string } }]];
  resize_keyboard: true;
  is_persistent: true;
};

function appBase(): string {
  return publicAppUrl();
}

/**
 * Bottom button in the same slot as "Raqamni yuborish".
 * It stays hidden through the phone confirmation, then appears on the next bot message and remains.
 */
export async function barberEntryState(telegramId: string): Promise<{
  keyboard: BarberEntryKeyboard | null;
  justShown: boolean;
} | null> {
  const id = String(telegramId);
  const [row] = await db
    .select({
      userId: usersTable.id,
      noticeCount: usersTable.botNoticeCount,
      shown: usersTable.botEntryButton,
    })
    .from(usersTable)
    .where(eq(usersTable.telegramId, id))
    .limit(1);
  if (!row) return null;

  let count = row.noticeCount ?? 0;
  const already = row.shown === true;
  if (!already) {
    count += 1;
    await db
      .update(usersTable)
      .set({
        botNoticeCount: count,
        botEntryButton: entryButtonReady(count),
        updatedAt: new Date(),
      })
      .where(eq(usersTable.telegramId, id));
  }
  if (!entryButtonReady(count)) return { keyboard: null, justShown: false };

  const url = `${appBase()}/dashboard?entry=${encodeURIComponent(signAppEntry(row.userId))}&gate=1`;
  return {
    keyboard: {
      keyboard: [[{ text: BARBER_ENTRY_BUTTON, web_app: { url } }]],
      resize_keyboard: true,
      is_persistent: true,
    },
    justShown: !already,
  };
}

export async function barberEntryMarkup(telegramId: string): Promise<BarberEntryKeyboard | null> {
  const state = await barberEntryState(telegramId);
  return state?.keyboard ?? null;
}
