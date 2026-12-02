import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/i18n/LanguageContext";
import { pick } from "@/i18n/pick";
import { Layout } from "@/components/Layout";
import { Link } from "wouter";
import { ChevronRight, X } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import {
  installPromptReady,
  isAndroidDevice,
  isInsideTelegram,
  isInstalledApp,
  isIosBrowser,
  onInstallChange,
  openOutsideBrowser,
  promptInstall,
  siteAddress,
} from "@/lib/pwa-install";

// ── Types ─────────────────────────────────────────────────────────────────────
interface MenuItem {
  href?: string;
  emoji: string;
  label: string;
  sub: string;
  onClick?: () => void;
}

// ── Single menu row ───────────────────────────────────────────────────────────
function MenuRow({ item, index }: { item: MenuItem; index: number }) {
  const inner = (
    <div className="flex items-center gap-4 px-4 py-3.5 rounded-2xl border bg-card border-white/6 hover:bg-white/4 hover:border-white/10 cursor-pointer group transition-all">
      {/* Emoji bubble */}
      <div className="w-10 h-10 rounded-xl bg-primary/10 group-hover:bg-primary/15 flex items-center justify-center shrink-0 transition-colors text-xl">
        {item.emoji}
      </div>

      {/* Text */}
      <div className="flex-1 min-w-0">
        <p className="font-semibold text-sm leading-tight text-foreground">
          {item.label}
        </p>
        <p className="text-xs text-muted-foreground/70 mt-0.5 truncate">{item.sub}</p>
      </div>

      {/* Chevron */}
      <ChevronRight className="w-4.5 h-4.5 text-muted-foreground/60 group-hover:text-primary transition-colors shrink-0" />
    </div>
  );

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.1 + index * 0.04 }}
    >
      {item.onClick ? (
        <button className="w-full text-left" onClick={item.onClick}>{inner}</button>
      ) : item.href ? (
        <Link href={item.href}>{inner}</Link>
      ) : inner}
    </motion.div>
  );
}

// ── Individual view ───────────────────────────────────────────────────────────
function IndividualSettings({ userName }: { userName: string }) {
  const { t } = useTranslation();

  const items: MenuItem[] = [
    { href: "/settings/profile",   emoji: "👤", label: t("settings.profile.solo"),    sub: t("settings.profile.solo_sub") },
    { href: "/settings/page",      emoji: "🌐", label: t("settings.page.solo"),        sub: t("settings.page.solo_sub") },
    { href: "/settings/analytics", emoji: "📊", label: t("settings.analytics"),        sub: t("settings.analytics_sub") },
    { href: "/settings/general",   emoji: "⚙️", label: t("settings.general"),          sub: t("settings.notifications_sub") },
    { href: "/settings/feedback",  emoji: "💬", label: t("settings.feedback"),         sub: t("settings.feedback_sub") },
  ];

  return (
    <>
      {/* Profile card */}
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className="bg-gradient-to-br from-primary/15 via-primary/8 to-transparent border border-primary/15 rounded-2xl p-5 mb-6 flex items-center gap-4"
      >
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-primary/30 to-primary/10 border border-primary/25 flex items-center justify-center font-display font-bold text-primary text-2xl uppercase shadow-lg shadow-primary/10 shrink-0">
          {userName.charAt(0)}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-display font-bold text-foreground text-xl leading-tight break-words">
            {userName}
          </p>
          <p className="text-sm text-muted-foreground mt-0.5">{t("settings.role.solo")}</p>
          <div className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-green-500/10 border border-green-500/20">
            <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
            <span className="text-xs font-semibold text-green-400">{t("settings.active")}</span>
          </div>
        </div>
      </motion.div>

      <div className="space-y-2">
        {items.map((item, i) => (
          <MenuRow key={item.label} item={item} index={i} />
        ))}
        <InstallAppCard index={items.length} />
      </div>
    </>
  );
}

// ── Team view ─────────────────────────────────────────────────────────────────
function TeamSettings({ brandName, userName }: { brandName: string; userName: string }) {
  const { t } = useTranslation();
  const displayBrand = brandName || userName || "Barbershop";

  const items: MenuItem[] = [
    { href: "/settings/profile",   emoji: "🏢",  label: t("settings.profile.team"),   sub: t("settings.profile.team_sub") },
    { href: "/settings/page",      emoji: "🌐",  label: t("settings.page.team"),       sub: t("settings.page.team_sub") },
    { href: "/settings/analytics", emoji: "📊",  label: t("settings.analytics"),       sub: t("settings.analytics_sub") },
    { href: "/settings/barbers",   emoji: "👷‍♂️", label: t("settings.barbers"),         sub: t("settings.barbers_sub") },
    { href: "/settings/general",   emoji: "⚙️",  label: t("settings.general"),         sub: t("settings.notifications_sub") },
    { href: "/settings/feedback",  emoji: "💬",  label: t("settings.feedback"),        sub: t("settings.feedback_sub") },
  ];

  return (
    <>
      {/* Profile card */}
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className="bg-gradient-to-br from-amber-500/12 via-amber-500/6 to-transparent border border-amber-500/15 rounded-2xl p-5 mb-6 flex items-center gap-4"
      >
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-amber-500/25 to-amber-500/8 border border-amber-500/20 flex items-center justify-center font-display font-bold text-amber-400 text-2xl uppercase shadow-lg shadow-amber-500/10 shrink-0">
          {displayBrand.charAt(0)}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-display font-bold text-foreground text-xl leading-tight truncate">
            {displayBrand}
          </p>
          <p className="text-sm text-muted-foreground mt-0.5">
            4 {t("settings.team_count")} <span className="text-amber-400 font-semibold">{t("settings.role.team_admin")}</span>
          </p>
          <div className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-green-500/10 border border-green-500/20">
            <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
            <span className="text-xs font-semibold text-green-400">{t("settings.active")}</span>
          </div>
        </div>
      </motion.div>

      <div className="space-y-2">
        {items.map((item, i) => (
          <MenuRow key={item.label} item={item} index={i} />
        ))}
        <InstallAppCard index={items.length} />
      </div>
    </>
  );
}

// ── Barber member view ───────────────────────────────────────────────────────
function BarberMemberSettings({ userName }: { userName: string }) {
  const { t } = useTranslation();

  const items: MenuItem[] = [
    { href: "/settings/profile",   emoji: "👤", label: t("settings.profile.solo"),    sub: t("settings.profile.solo_sub") },
    { href: "/settings/analytics", emoji: "📊", label: t("settings.analytics"),        sub: t("settings.analytics_sub") },
    { href: "/settings/general",   emoji: "⚙️", label: t("settings.general"),          sub: t("settings.notifications_sub") },
    { href: "/settings/feedback",  emoji: "💬", label: t("settings.feedback"),         sub: t("settings.feedback_sub") },
  ];

  return (
    <>
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className="bg-gradient-to-br from-primary/15 via-primary/8 to-transparent border border-primary/15 rounded-2xl p-5 mb-6 flex items-center gap-4"
      >
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-primary/30 to-primary/10 border border-primary/25 flex items-center justify-center font-display font-bold text-primary text-2xl uppercase shadow-lg shadow-primary/10 shrink-0">
          {userName.charAt(0)}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-display font-bold text-foreground text-xl leading-tight truncate">
            {userName}
          </p>
          <p className="text-sm text-muted-foreground mt-0.5">{t("settings.role.member")}</p>
          <div className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-green-500/10 border border-green-500/20">
            <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
            <span className="text-xs font-semibold text-green-400">{t("settings.active")}</span>
          </div>
        </div>
      </motion.div>

      <div className="space-y-2">
        {items.map((item, i) => (
          <MenuRow key={item.label} item={item} index={i} />
        ))}
        <InstallAppCard index={items.length} />
      </div>
    </>
  );
}

function InstallAppCard({ index }: { index: number }) {
  const { lang } = useTranslation();
  const [hidden, setHidden] = useState(() => isInstalledApp() && !isInsideTelegram());
  const [help, setHelp] = useState<"ios" | "menu" | "telegram" | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (isInsideTelegram()) setHidden(false);
    return onInstallChange(() => {
      if (isInsideTelegram()) {
        setHidden(false);
        return;
      }
      if (isInstalledApp()) setHidden(true);
    });
  }, []);

  if (hidden) return null;

  function closeHelp() {
    setHelp(null);
    setCopied(false);
  }

  async function copySiteLink() {
    const url = siteAddress();
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const input = document.createElement("textarea");
      input.value = url;
      input.setAttribute("readonly", "");
      input.style.position = "fixed";
      input.style.left = "-9999px";
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      input.remove();
    }
    setCopied(true);
  }

  async function install() {
    if (isInsideTelegram()) {
      setHelp("telegram");
      return;
    }
    if (installPromptReady()) {
      const result = await promptInstall();
      if (result === "accepted") setHidden(true);
      if (result === "unavailable") setHelp(isIosBrowser() ? "ios" : "menu");
      return;
    }
    setHelp(isIosBrowser() ? "ios" : "menu");
  }

  return (
    <>
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.1 + index * 0.04 }}
      >
        <div className="flex items-center gap-4 px-4 py-3.5 rounded-2xl border bg-card border-white/6">
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0 text-xl">
            📱
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-sm leading-tight text-foreground">
              {pick(lang, "Ilovani telefon ekraniga qo‘yish", "Поставить на экран телефона")}
            </p>
            <p className="text-xs text-muted-foreground/70 mt-0.5">
              {pick(lang, "Asosiy ekranga tez kirish uchun qo‘shish", "Для быстрого входа с главного экрана")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void install()}
            className="shrink-0 rounded-full bg-primary px-3 py-1.5 text-xs font-bold text-black"
          >
            {pick(lang, "O‘rnatish ↓", "Установить ↓")}
          </button>
        </div>
      </motion.div>
      {help && createPortal(
        <AnimatePresence>
          <motion.div className="fixed inset-0 z-[400] flex items-end" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <button type="button" className="absolute inset-0 bg-black/80" onClick={closeHelp} aria-label={pick(lang, "Yopish", "Закрыть")} />
            <motion.div
              initial={{ y: 40 }}
              animate={{ y: 0 }}
              exit={{ y: 40 }}
              className="relative w-full rounded-t-3xl border border-white/10 bg-[#1c1c20] px-5 pb-8 pt-4"
            >
              <button
                type="button"
                onClick={closeHelp}
                className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-foreground"
                aria-label={pick(lang, "Yopish", "Закрыть")}
              >
                <X className="h-4 w-4" />
              </button>
              <h2 className="pr-10 text-lg font-bold text-foreground">
                {pick(lang, "Telefon ekraniga qo‘yish", "На экран телефона")}
              </h2>
              {help === "telegram" ? (
                <div className="mt-4">
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {pick(
                      lang,
                      "O‘rnatish uchun saytni Chrome yoki Safari’da oching. U yerda hisobingizga qayta kirasiz, keyin ilovani telefon ekraniga qo‘shasiz.",
                      "Для установки откройте сайт в Chrome или Safari. Там снова войдите в аккаунт и добавьте приложение на экран.",
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() => openOutsideBrowser()}
                    className="mt-4 w-full rounded-2xl border border-white/15 py-3 text-sm font-bold text-foreground"
                  >
                    {pick(
                      lang,
                      isAndroidDevice() ? "Chrome’da ochish" : "Brauzerda ochish",
                      isAndroidDevice() ? "Открыть в Chrome" : "Открыть в браузере",
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void copySiteLink()}
                    className="mt-3 w-full rounded-2xl border border-white/15 py-3 text-sm font-bold text-foreground"
                  >
                    {pick(lang, "Linkni nusxalash", "Скопировать ссылку")}
                  </button>
                  {copied && (
                    <p className="mt-2 text-center text-sm font-semibold text-primary">
                      {pick(lang, "Link nusxalandi", "Ссылка скопирована")}
                    </p>
                  )}
                </div>
              ) : help === "ios" ? (
                <ol className="mt-4 space-y-3 text-sm text-foreground">
                  <li>{pick(lang, "1. Pastdagi Ulashish tugmasini bosing", "1. Нажмите «Поделиться» внизу")}</li>
                  <li>{pick(lang, "2. Asosiy ekranga qo‘shish ni tanlang", "2. Выберите «На экран Домой»")}</li>
                  <li>{pick(lang, "3. Qo‘shish ni bosing", "3. Нажмите «Добавить»")}</li>
                </ol>
              ) : (
                <p className="mt-4 text-sm leading-relaxed text-muted-foreground">
                  {pick(
                    lang,
                    "Brauzer menyusidan (uch nuqta) “Ilovani o‘rnatish” yoki “Asosiy ekranga qo‘shish” ni bosing.",
                    "В меню браузера (три точки) нажмите «Установить приложение» или «Добавить на главный экран».",
                  )}
                </p>
              )}
              <button
                type="button"
                onClick={closeHelp}
                className="mt-6 w-full rounded-2xl bg-primary py-3 text-sm font-bold text-black"
              >
                {pick(lang, "Yopish", "Закрыть")}
              </button>
            </motion.div>
          </motion.div>
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}

// ── Root ──────────────────────────────────────────────────────────────────────
export default function Settings() {
  const { user } = useAuth();
  const { t } = useTranslation();
  const isTeam = user?.mode === "team";
  const isMember = (user?.mode as string) === "barber_member";
  const userName = user?.name || user?.username || "Barber";
  const brandName = user?.brandName || "";

  return (
    <Layout>
      <div className="mb-6">
        <h1 className="text-2xl font-display font-bold text-foreground">{t("settings.title")}</h1>
      </div>

      {isTeam
        ? <TeamSettings brandName={brandName} userName={userName} />
        : isMember
          ? <BarberMemberSettings userName={userName} />
          : <IndividualSettings userName={userName} />
      }
    </Layout>
  );
}
