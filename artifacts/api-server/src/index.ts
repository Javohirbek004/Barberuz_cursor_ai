import "./load-env";
import app from "./app";
import { registerWebhook, refreshBotIdentity, isBotConfigured, startDevPolling } from "./lib/telegram-bot";
import { productionHost, shouldPollTelegram, shouldRegisterTelegramWebhook } from "./lib/telegram-token";
import { startReminderJob } from "./lib/reminders";
import { startAbandonedAccountCleanup } from "./lib/abandoned-accounts";
import { normalizeStoredClientPhones } from "./lib/phone-migration";
import { moveSlugToProfileName } from "./lib/public-slug";
import { assertAuthSecrets } from "./lib/auth";
import { watchConsoleErrors } from "./lib/owner-metrics";
import { announceUnexpectedRestart, markCleanStop } from "./lib/owner-daily-report";
import { startOwnerBotPolling } from "./lib/owner-notify";
import { dailyReportText } from "./lib/owner-report";

watchConsoleErrors();
assertAuthSecrets();

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error("PORT environment variable is required but was not provided.");
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, async () => {
  console.log(`Server listening on port ${port}`);
  startReminderJob();
  startAbandonedAccountCleanup();

  // Owner reports run on their own bot, so they work even when the client bot is off.
  startOwnerBotPolling(() => dailyReportText());
  void announceUnexpectedRestart();
  installShutdownHooks(server);

  normalizeStoredClientPhones()
    .then(({ renamed, merged }) => {
      if (renamed || merged) console.log(`[PhoneCleanup] standardised ${renamed} number(s), merged ${merged} duplicate card(s)`);
    })
    .catch((err) => console.error("[PhoneCleanup] failed:", err));

  moveSlugToProfileName("sardor-2000", "Javohir")
    .then((moved) => {
      if (moved) console.log("[PublicSlug] page address is now javohir");
    })
    .catch((err) => console.error("[PublicSlug] rename failed:", err));

  if (!isBotConfigured()) {
    if (shouldRegisterTelegramWebhook()) {
      console.warn("[TelegramBot] TELEGRAM_BOT_TOKEN is not set on this server.");
    } else {
      console.warn(
        "[TelegramBot] Local test bot is off. Production bot stays on Render. " +
        "Set TELEGRAM_BOT_TOKEN_TEST to use a separate test bot locally.",
      );
    }
    return;
  }

  // Local: poll only a TEST bot. Never getUpdates on the live token.
  if (shouldPollTelegram()) {
    startDevPolling();
    return;
  }

  if (!shouldRegisterTelegramWebhook()) return;

  setTimeout(async () => {
    await refreshBotIdentity();
    const domain = productionHost();
    const webhookUrl = `https://${domain}/api/telegram/webhook`;
    console.log(`[TelegramBot] Registering webhook: ${webhookUrl}`);
    await registerWebhook(webhookUrl);
  }, 3000);
});

let shutdownInstalled = false;

/**
 * Railway sends SIGTERM on a normal stop. Mark it so the next start is not treated as
 * a crash, and let requests in flight finish instead of cutting them off.
 */
function installShutdownHooks(server: import("http").Server): void {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  const finish = (signal: string) => {
    void markCleanStop().finally(() => {
      console.log(`[Server] ${signal} received, stopping cleanly`);
      server.close(() => process.exit(0));
      // Railway escalates to SIGKILL on its own; this only shortens the wait.
      setTimeout(() => process.exit(0), 5000).unref();
    });
  };
  process.once("SIGTERM", () => finish("SIGTERM"));
  process.once("SIGINT", () => finish("SIGINT"));
}
