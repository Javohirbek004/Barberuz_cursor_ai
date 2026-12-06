import { ONBOARDING_HINT_KEY } from "@/lib/onboarding";

export const PAGE_TOUR_KEY = "barber_page_tour";

export type PageTourStep = "settings" | "mypage" | "qr" | "link";

const STEPS: PageTourStep[] = ["settings", "mypage", "qr", "link"];

function emit() {
  window.dispatchEvent(new Event("barber-tour"));
}

export function readPageTour(): PageTourStep | "" {
  try {
    const value = localStorage.getItem(PAGE_TOUR_KEY) || "";
    if (STEPS.includes(value as PageTourStep)) return value as PageTourStep;
  } catch {
    /* storage can be blocked */
  }
  return "";
}

export function writePageTour(step: PageTourStep | "") {
  try {
    if (!step) localStorage.removeItem(PAGE_TOUR_KEY);
    else localStorage.setItem(PAGE_TOUR_KEY, step);
  } catch {
    /* storage can be blocked */
  }
  emit();
}

export function armPageTour() {
  try { localStorage.removeItem(ONBOARDING_HINT_KEY); } catch { /* storage can be blocked */ }
  writePageTour("settings");
}

export function skipPageTour() {
  try { localStorage.removeItem(ONBOARDING_HINT_KEY); } catch { /* storage can be blocked */ }
  writePageTour("");
}

export function finishPageTour() {
  try { localStorage.setItem(ONBOARDING_HINT_KEY, "1"); } catch { /* storage can be blocked */ }
  writePageTour("");
}

export function advancePageTour(from: PageTourStep) {
  if (readPageTour() !== from) return;
  if (from === "settings") writePageTour("mypage");
  else if (from === "mypage") writePageTour("qr");
  else if (from === "qr") writePageTour("link");
  else finishPageTour();
}

export function accountMode(): string {
  try {
    const saved = JSON.parse(localStorage.getItem("barber_user") || "null") as { mode?: string } | null;
    return typeof saved?.mode === "string" ? saved.mode : "solo";
  } catch {
    return "solo";
  }
}
