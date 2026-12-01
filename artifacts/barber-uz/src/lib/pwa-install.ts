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

type TelegramWindow = Window & {
  Telegram?: { WebApp?: unknown };
  TelegramWebviewProxy?: unknown;
};

export function isInsideTelegram(): boolean {
  if (typeof window === "undefined") return false;
  if (/Telegram/i.test(navigator.userAgent || "")) return true;
  const view = window as TelegramWindow;
  return Boolean(view.Telegram?.WebApp || view.TelegramWebviewProxy);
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

export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  if (!deferred) return "unavailable";
  const prompt = deferred;
  deferred = null;
  notify();
  await prompt.prompt();
  const choice = await prompt.userChoice;
  if (choice.outcome === "accepted") rememberInstalled();
  notify();
  return choice.outcome;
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
