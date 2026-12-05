/** Notices after phone confirmation before the lasting bottom button appears. */
export const ENTRY_BUTTON_AFTER_NOTICES = 1;

export function entryButtonReady(noticeCount: number): boolean {
  return noticeCount >= ENTRY_BUTTON_AFTER_NOTICES;
}
