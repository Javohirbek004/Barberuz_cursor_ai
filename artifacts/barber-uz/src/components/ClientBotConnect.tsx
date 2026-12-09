import { useEffect, useState } from "react";
import { Loader2, X, Copy, Check } from "lucide-react";
import QRCode from "react-qr-code";
import { useBotUsername } from "@/lib/bot-link";
import { useTranslation } from "@/i18n/LanguageContext";
import { pick } from "@/i18n/pick";

function inviteText(barberName: string, botUsername: string, clientId: string): string {
  return `Salom! Sartaroshingiz ${barberName} qabuliga yozildingiz. Broningizni boshqarish, eslatmalar olish va keyingi safar 24/7 navbatga yozilish uchun quyidagi havola orqali botga o‘ting: https://t.me/${botUsername}?start=client_${clientId}`;
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    return;
  } catch {
    const area = document.createElement("textarea");
    area.value = value;
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
}

export function ClientBotConnect({
  clientId,
  clientName,
  barberName,
  bookingTime,
}: {
  clientId: string;
  clientName: string;
  phone?: string | null;
  barberName: string;
  bookingDate?: string;
  bookingTime?: string;
}) {
  const botUsername = useBotUsername();
  const { lang } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const botLink = `https://t.me/${botUsername}?start=client_${clientId}`;

  async function handleCopy() {
    if (loading || copied) return;
    setLoading(true);
    
    // Smooth transition
    await new Promise((resolve) => setTimeout(resolve, 300));
    
    const text = inviteText(barberName || "usta", botUsername, clientId);
    await copyText(text);
    
    setLoading(false);
    setCopied(true);
  }

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <>
      {/* Botga ulash triggering box */}
      <div
        data-testid="bot-link-box"
        className="mt-3 rounded-2xl border border-primary/45 bg-primary/10 px-3 py-3"
      >
        <p className="mb-2 text-xs text-muted-foreground">{pick(lang, "Bot holati", "Статус бота")}</p>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-bold text-primary">{pick(lang, "⚠️ Botga ulanmagan", "⚠️ Не подключён к боту")}</span>
          <button
            type="button"
            data-testid="bot-link-button"
            onClick={() => setOpen(true)}
            className="shrink-0 rounded-xl bg-primary px-3.5 py-2 text-sm font-extrabold text-primary-foreground transition-all active:scale-[0.98]"
          >
            {pick(lang, "Botga ulash", "Подключить к боту")}
          </button>
        </div>
        <p className="mt-2 text-[13px] font-medium leading-snug text-muted-foreground">
          {pick(lang, "Mijozga eslatmalar borishi uchun botga ulang", "Подключите к боту, чтобы клиент получал напоминания")}
        </p>
      </div>

      {/* Dark-mode compact Bottom Sheet (Mobile) & Modal (Desktop) */}
      {open && (
        <div className="fixed inset-0 z-[230] flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4 animate-in fade-in duration-200">
          {/* Scrim click to close */}
          <div className="absolute inset-0" onClick={() => setOpen(false)} />
          
          <div className="relative w-full max-w-md bg-[#0A1929] border border-[#F0B428]/35 p-5 rounded-t-[28px] sm:rounded-[24px] shadow-2xl flex flex-col z-10 animate-in slide-in-from-bottom duration-300 sm:zoom-in-95">
            {/* Grab handle for bottom sheet on mobile */}
            <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mb-4 sm:hidden" />

            {/* Header */}
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-lg font-bold text-white font-display leading-tight">
                {pick(lang, "Mijozni botga ulash", "Подключить клиента")}
              </h2>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="h-8 w-8 rounded-lg bg-white/5 border border-white/10 text-white/70 flex items-center justify-center transition-all hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Subtitle */}
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground/90 pr-2">
              {pick(
                lang,
                "Mijoz QR kodni skanerlab, botga oʻtib raqamini yuborsin — shunda botga ulanadi.",
                "Клиент должен отсканировать QR-код, перейти в бот и отправить свой номер."
              )}
            </p>

            {/* QR Code wrapper */}
            <div className="mt-5 bg-white rounded-[20px] p-4.5 flex justify-center items-center shadow-lg w-max mx-auto border border-white/5">
              <QRCode value={botLink} size={170} level="M" bgColor="#ffffff" fgColor="#0A1929" />
            </div>

            {/* Client name and booking time badge */}
            <div className="mt-4 mx-auto flex items-center justify-center gap-1.5 bg-[#F0B428]/10 border border-[#F0B428]/25 rounded-full px-3.5 py-1.5 text-xs font-semibold text-[#f4d289] w-max max-w-full">
              <span className="w-1.5 h-1.5 rounded-full bg-[#F0B428] animate-pulse" />
              <span className="truncate">
                {clientName}{bookingTime ? ` · ${bookingTime}` : ""}
              </span>
            </div>

            {/* Copy CTA button */}
            <button
              type="button"
              onClick={handleCopy}
              disabled={loading}
              className="mt-5 h-12 w-full rounded-xl bg-[#F0B428] text-sm font-bold text-[#0A1929] flex items-center justify-center gap-2 shadow-[0_8px_20px_rgba(240,180,40,0.22)] transition-all hover:bg-[#f2bd3f] active:scale-[0.98] disabled:opacity-85"
            >
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{pick(lang, "Tayyorlanmoqda...", "Подготовка...")}</span>
                </>
              ) : copied ? (
                <>
                  <Check className="h-4 w-4" />
                  <span>{pick(lang, "Nusxalandi ✓", "Скопировано ✓")}</span>
                </>
              ) : (
                <>
                  <Copy className="h-4 w-4" />
                  <span>
                    {pick(lang, "Bot linki va xabarini nusxalash", "Копировать ссылку и сообщение")}
                  </span>
                </>
              )}
            </button>
            
            {/* Safe area padding for mobile home indicator */}
            <div className="h-2 sm:h-0" />
          </div>
        </div>
      )}
    </>
  );
}
