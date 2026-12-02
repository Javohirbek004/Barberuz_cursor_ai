type InstallPrompt = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let deferred: InstallPrompt | null = null;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

function rememberInstalled() {
  try {
    localStorage.setItem("zumio_pwa_installed", "true");
  } catch { /* storage can be blocked */ }
}

type TelegramWebApp = {
  initData?: string;
  platform?: string;
  openLink?: (url: string, options?: { try_instant_view?: boolean }) => void;
};

type TelegramWindow = Window & {
  Telegram?: { WebApp?: TelegramWebApp };
  TelegramWebviewProxy?: unknown;
};

export function isInsideTelegram(): boolean {
  if (typeof window === "undefined") return false;
  if (/Telegram/i.test(navigator.userAgent || "")) return true;
  const view = window as TelegramWindow;
  if (view.TelegramWebviewProxy) return true;
  const webApp = view.Telegram?.WebApp;
  if (!webApp) return false;
  if (typeof webApp.initData === "string" && webApp.initData.length > 0) return true;
  return Boolean(webApp.platform && webApp.platform !== "unknown");
}

export function isInstalledApp(): boolean {
  if (typeof window === "undefined") return false;
  if (isInsideTelegram()) return false;
  const ios = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const standalone = window.matchMedia("(display-mode: standalone)").matches;
  let saved = false;
  try {
    saved = localStorage.getItem("zumio_pwa_installed") === "true";
  } catch { /* storage can be blocked */ }
  return ios || standalone || saved;
}

export function installPromptReady(): boolean {
  return deferred !== null;
}

export function onInstallChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isIosBrowser(): boolean {
  const ua = navigator.userAgent;
  const ipad = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  return /iphone|ipad|ipod/i.test(ua) || ipad;
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  if (/android/i.test(navigator.userAgent || "")) return true;
  const view = window as TelegramWindow;
  return view.Telegram?.WebApp?.platform === "android";
}

export function siteAddress(): string {
  return window.location.origin;
}

export function chromeOpenHref(page = siteAddress()): string {
  const url = new URL(page);
  const fallback = encodeURIComponent(url.href);
  return `intent://${url.host}/#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${fallback};end`;
}

export function openOutsideBrowser(): "opened" | "intent" | "unavailable" {
  const page = siteAddress();
  const webApp = (window as TelegramWindow).Telegram?.WebApp;
  if (typeof webApp?.openLink === "function") {
    try {
      webApp.openLink(page, { try_instant_view: false });
      return "opened";
    } catch {
      /* Telegram refused the outside open */
    }
  }
  if (isAndroidDevice()) {
    window.location.href = chromeOpenHref(page);
    return "intent";
  }
  return "unavailable";
}

export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  if (!deferred) return "unavailable";
  const prompt = deferred;
  try {
    await prompt.prompt();
    const choice = await prompt.userChoice;
    deferred = null;
    if (choice.outcome === "accepted") rememberInstalled();
    notify();
    return choice.outcome;
  } catch {
    deferred = null;
    notify();
    return "unavailable";
  }
}

export function captureInstallPrompt() {
  if (typeof window === "undefined") return;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferred = event as InstallPrompt;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    rememberInstalled();
    notify();
  });
}
