export const ONBOARDING_PENDING_KEY = "barber_onboarding_pending";
export const ONBOARDING_READY_KEY = "barber_page_ready";
export const ONBOARDING_INTRO_KEY = "barber_onboarding_intro";
export const ONBOARDING_COMPLETED_KEY = "onboarding_completed";
export const ONBOARDING_GREET_KEY = "barber_onboarding_greet";
export const ONBOARDING_HINT_KEY = "barber_onboarding_hint";

let greetOn = false;

export function noteGreetStart() {
  greetOn = true;
}

export function noteGreetEnd() {
  if (!greetOn) return;
  greetOn = false;
  window.dispatchEvent(new Event("barber-greet-done"));
}

export function isGreetShowing() {
  return greetOn;
}

/** Where a signed-in barber should land. New accounts finish the 6 screens first. */
export function pathAfterAuth(): string {
  try {
    if (localStorage.getItem(ONBOARDING_PENDING_KEY) === "1" && localStorage.getItem("barber_token")) {
      return "/onboarding";
    }
  } catch {
    /* storage can be blocked */
  }
  return "/dashboard";
}

function forgetSignup() {
  try {
    localStorage.removeItem(ONBOARDING_PENDING_KEY);
    localStorage.removeItem("barber_token");
    localStorage.removeItem("barber_user");
  } catch {
    /* storage can be blocked */
  }
}

/** The phone mark alone never opens the setup pages. The account on the server decides. */
export function pathForAccount(user: { onboardingCompleted?: boolean } | null): "/onboarding" | "/dashboard" | "/register" {
  if (!user) {
    forgetSignup();
    return "/register";
  }
  try {
    if (user.onboardingCompleted === true) {
      localStorage.removeItem(ONBOARDING_PENDING_KEY);
      localStorage.setItem(ONBOARDING_COMPLETED_KEY, "true");
      return "/dashboard";
    }
    // Incomplete setup always returns to the setup screens, even if the local flag was lost.
    localStorage.setItem(ONBOARDING_PENDING_KEY, "1");
    return "/onboarding";
  } catch {
    /* storage can be blocked */
  }
  return user.onboardingCompleted === true ? "/dashboard" : "/onboarding";
}

/** Ask the server who this phone is before choosing registration, setup, or the main page. */
export async function accountStartPath(): Promise<"/onboarding" | "/dashboard" | "/register"> {
  let token = "";
  try { token = localStorage.getItem("barber_token") || ""; } catch { return "/register"; }
  if (!token || token.startsWith("barber_token_")) {
    try { localStorage.removeItem(ONBOARDING_PENDING_KEY); } catch { /* storage can be blocked */ }
    return "/register";
  }
  try {
    const res = await fetch("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return pathForAccount(null);
    const user = await res.json() as { onboardingCompleted?: boolean };
    return pathForAccount(user);
  } catch {
    return pathAfterAuth() === "/onboarding" ? "/onboarding" : "/dashboard";
  }
}
