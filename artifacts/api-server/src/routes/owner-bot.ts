/**
 * Owner-only checks for the notification bot.
 *
 * GET  /api/owner-bot/status — is the token and destination chat in place?
 * POST /api/owner-bot/test   — send one short sample so the owner can confirm.
 * POST /api/owner-bot/report — build and send the evening report right now.
 *
 * All three need the X-Admin-Secret header, exactly like the other admin routes.
 * The token itself is never returned.
 */

import { Router } from "express";
import { adminAuth } from "../v1/middleware/adminAuth";
import { notifyOwner, ownerBotToken, ownerBotUsername, ownerChatId, sendOwnerNow } from "../lib/owner-notify";
import { dailyReportText } from "../lib/owner-report";

const router = Router();

router.get("/status", adminAuth, async (_req, res) => {
  const token = ownerBotToken();
  if (!token) {
    res.json({
      ok: false,
      tokenConfigured: false,
      message: "OWNER_BOT_TOKEN (yoki ADMIN_BOT_TOKEN) serverda topilmadi.",
    });
    return;
  }
  res.json({
    ok: true,
    tokenConfigured: true,
    username: await ownerBotUsername(),
    chatReady: Boolean(ownerChatId()),
  });
});

router.post("/test", adminAuth, async (_req, res) => {
  if (!ownerBotToken()) {
    res.status(503).json({ ok: false, message: "Bot kaliti serverda topilmadi." });
    return;
  }
  const sent = await sendOwnerNow([
    "✅ <b>Sinov xabari</b>",
    "",
    "Bu xabar Zumio hisobot botidan keldi.",
    "Endi yangi sartarosh, kechki hisobot va jiddiy ogohlantirish shu yerga keladi.",
    "/hisobot — hisobotni hoziroq ko‘rish",
  ].join("\n"));
  if (!sent) {
    res.status(502).json({
      ok: false,
      message: "Telegram qabul qilmadi. Botni ochib Start bosganingizni tekshiring.",
    });
    return;
  }
  res.json({ ok: true, message: "Sinov xabari yuborildi. Telegramda tekshiring." });
});

router.post("/report", adminAuth, async (_req, res) => {
  if (!ownerBotToken()) {
    res.status(503).json({ ok: false, message: "Bot kaliti serverda topilmadi." });
    return;
  }
  const text = await dailyReportText();
  const sent = await sendOwnerNow(text);
  if (!sent) {
    res.status(502).json({
      ok: false,
      message: "Telegram qabul qilmadi. Botni ochib Start bosganingizni tekshiring.",
      preview: text,
    });
    return;
  }
  res.json({ ok: true, message: "Hisobot yuborildi.", preview: text });
});

export default router;
