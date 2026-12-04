import { useState, useRef, useEffect, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "@/i18n/LanguageContext";
import { useAuth } from "@/hooks/useAuth";
import {
  useGetDashboardStats,
  useListBookings,
  useGetProfile,
  useUpdateBooking,
  getListClientsQueryKey,
} from "@workspace/api-client-react";
import type { Booking } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { bookingDay, isOpenBooking, tashkentClock, visitHasEnded } from "@/lib/booking-feed";
import { BookingStatusBadge, BotUnlinkedBang, bookingLook, showsBotGap } from "@/components/BookingStatusBadge";
import { Layout } from "@/components/Layout";
import { BookingRowsSkeleton, DashboardSkeleton } from "@/components/PageSkeletons";
import { openBarberBot } from "@/lib/bot-link";
import { ONBOARDING_GREET_KEY, ONBOARDING_PENDING_KEY } from "@/lib/onboarding";
import { entryFailurePath } from "@/lib/entry-destination";
import { NoShowConfirmModal } from "@/components/NoShowConfirmModal";
import { Card } from "@/components/ui/card";
import {
  CalendarDays, Wallet, Timer, Clock, Calendar, CheckCircle2, XCircle,
  HardHat, Armchair, ChevronRight, TriangleAlert,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { BookingDetailModal } from "@/components/BookingDetailModal";
import { BookingNoteBadge } from "@/components/BookingNoteBadge";
import { noteFromBooking } from "@/lib/booking-note";
import { IncomeAnalyticsSheet } from "@/pages/settings/IncomeAnalyticsSheet";
import { SlotPeriodTabs } from "@/components/SlotPeriodTabs";
import { dashboardEmptyCopy } from "@/lib/dashboard-empty";
import {
  resolveDaySchedule,
  filterSlotsByPeriod,
  generateSmartSlots,
  bookingsToIntervals,
  lunchInterval,
  normalizeBuffer,
  type ScheduleSource,
  type SlotPeriod,
} from "@/lib/schedule";
import { APP_ORIGIN } from "@/lib/config";
import { countLabel, moneyLabel, pick } from "@/i18n/pick";
import { BookingFlowDialog } from "@/components/BookingFlowDialog";

// ── Uzbek date formatter ──────────────────────────────────────────────────────
const UZ_MONTHS = [
  "Yanvar", "Fevral", "Mart", "Aprel", "May", "Iyun",
  "Iyul", "Avgust", "Sentabr", "Oktabr", "Noyabr", "Dekabr",
];
const UZ_DAYS = ["Yakshanba", "Dushanba", "Seshanba", "Chorshanba", "Payshanba", "Juma", "Shanba"];
const RU_MONTHS = [
  "Января", "Февраля", "Марта", "Апреля", "Мая", "Июня",
  "Июля", "Августа", "Сентября", "Октября", "Ноября", "Декабря",
];
const RU_DAYS = ["Воскресенье", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота"];

function formatDateLocale(lang: string): string {
  const iso = tashkentClock().date;
  const [y, m, d] = iso.split("-").map(Number);
  const now = new Date(y || 1970, (m || 1) - 1, d || 1);
  const day = now.getDate();
  const month = now.getMonth();
  const weekday = now.getDay();
  if (lang === "ru") return `${day} ${RU_MONTHS[month]}, ${RU_DAYS[weekday]}`;
  return `${day}-${UZ_MONTHS[month]}, ${UZ_DAYS[weekday]}`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toMins(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function isDroppedBooking(status: string): boolean {
  return status === "cancelled" || status === "auto_cancelled";
}

function calcTotalDuration(bookings: Booking[], lang: string): string {
  let total = 0;
  for (const b of bookings) {
    if (isDroppedBooking(b.status)) continue;
    total += toMins(b.endTime) - toMins(b.startTime);
  }
  const h = Math.floor(total / 60);
  const m = total % 60;
  const time = lang === "ru" ? `${h}ч ${m}м` : `${h}s ${m}d`;
  return `${pick(lang, "Bandlik", "Занятость")} • ${time}`;
}

function countdownUntil(diffMins: number, lang: string): string {
  const hours = Math.floor(diffMins / 60);
  const minutes = diffMins % 60;
  if (lang === "ru") {
    if (hours > 0 && minutes > 0) return `через ${hours} ч ${minutes} мин`;
    if (hours > 0) return `через ${hours} ч`;
    return `через ${minutes} мин`;
  }
  if (hours > 0 && minutes > 0) return `${hours} soat ${minutes} daqiqadan keyin`;
  if (hours > 0) return `${hours} soatdan keyin`;
  return `${minutes} daqiqadan keyin`;
}

function calcNextBookingInfo(
  upcomingBookings: Booking[],
  now: Date,
  shift: { enabled: boolean; startMins: number; endMins: number },
  hadCompletedToday: boolean,
  lang: string,
): { main: string; sub: string; nextId: string | null } {
  const clock = tashkentClock(now);
  const nowMins = clock.mins;
  const today = clock.date;
  for (const b of upcomingBookings) {
    if (bookingDay(b.date) !== today) continue;
    const start = toMins(b.startTime);
    if (start <= nowMins) continue;
    return {
      main: countdownUntil(start - nowMins, lang),
      sub: b.startTime.slice(0, 5),
      nextId: b.id,
    };
  }
  if (!shift.enabled) return { main: pick(lang, "Bugun bronlar yo'q", "Сегодня записей нет"), sub: "", nextId: null };
  const beforeOpen = shift.enabled && nowMins < shift.startMins;
  if (beforeOpen && hadCompletedToday) return { main: pick(lang, "Kutilayotgan bron yo'q", "Ожидаемых записей нет"), sub: "", nextId: null };
  if (beforeOpen) return { main: pick(lang, "Ish vaqti hali boshlanmadi", "Рабочее время ещё не началось"), sub: "", nextId: null };
  const duringHours = shift.enabled && nowMins < shift.endMins;
  if (duringHours && !hadCompletedToday) return { main: pick(lang, "Hali bron yo'q", "Записей пока нет"), sub: "", nextId: null };
  return { main: pick(lang, "Bugun boshqa bron yo'q", "Сегодня других записей нет"), sub: "", nextId: null };
}

function serviceNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw.split(/[,·+]/).map((part) => part.trim()).filter(Boolean);
}

function canUseShare(data: ShareData): boolean {
  if (typeof navigator.share !== "function" || typeof navigator.canShare !== "function") return false;
  try {
    return navigator.canShare(data);
  } catch {
    return false;
  }
}

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

// ── Static team barbers ───────────────────────────────────────────────────────
const TEAM_BARBERS = [
  { id: "1", name: "Ali Karimov",    bookings: 4, active: true  },
  { id: "2", name: "Sardor Yusupov", bookings: 5, active: true  },
  { id: "3", name: "Jasur Toshev",   bookings: 0, active: true  },
  { id: "4", name: "Bobur Mirzayev", bookings: 0, active: false },
];

const MOCK_TEAM_BOOKINGS = [
  { id: "t1", time: "14:30", client: "Aziz",    service: "Soch oldirish", barber: "Sardor barber" },
  { id: "t2", time: "15:30", client: "Jamshid", service: "Fade",          barber: "Jasur barber"  },
  { id: "t3", time: "17:00", client: "Olim",    service: "Soqol",         barber: "Kamol barber"  },
];


// ── Stat card ─────────────────────────────────────────────────────────────────
function DetailsPill({ label }: { label: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold"
      style={{ color: "#FACC15", backgroundColor: "rgba(250,204,21,0.12)" }}
    >
      {label} ➔
    </span>
  );
}

interface StatCardProps {
  label: string;
  value: string | number;
  subtext?: string;
  pillLabel?: string;
  icon: React.ElementType;
  iconColor: string;
  loading?: boolean;
  delay?: number;
  onClick?: () => void;
  testId?: string;
}

function StatCard({
  label, value, subtext, pillLabel, icon: Icon, iconColor, loading, delay = 0, onClick, testId,
}: StatCardProps) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay }}
      onClick={!loading ? onClick : undefined}
      data-testid={testId}
      className={onClick ? "cursor-pointer select-none" : ""}
    >
      <Card className={`p-4 bg-card/50 backdrop-blur border-white/5 transition-colors h-full ${onClick ? "hover:border-primary/30 hover:bg-primary/5 active:scale-95" : "hover:border-white/10"}`}>
        <div className="flex items-center gap-2 mb-3">
          <div className={`p-2 rounded-lg bg-white/5 ${iconColor}`}>
            <Icon className="w-4 h-4" />
          </div>
          <h3 className="text-xs font-medium text-muted-foreground leading-tight">{label}</h3>
        </div>
        {loading ? (
          <div className="h-8 w-20 rounded-lg bg-white/8 animate-pulse" />
        ) : (
          <div className={`font-display font-bold text-foreground leading-tight ${pillLabel ? "mb-3" : ""} ${String(value).length > 10 ? "text-lg" : "text-2xl"}`}>
            {value}
          </div>
        )}
        {pillLabel && !loading && <DetailsPill label={pillLabel} />}
        {subtext && !loading && (
          <div className="text-xs text-muted-foreground/60 mt-1 truncate">{subtext}</div>
        )}
      </Card>
    </motion.div>
  );
}

// ── Interactive Card (clickable with gold pill) ───────────────────────────────
function InteractiveCard({
  label, value, pillLabel, icon: Icon, iconColor, loading, delay = 0, onClick,
}: {
  label: string; value: string; pillLabel: string;
  icon: React.ElementType; iconColor: string;
  loading?: boolean; delay?: number; onClick?: () => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay }}
      onClick={!loading ? onClick : undefined}
      className="cursor-pointer select-none"
    >
      <Card className="p-4 bg-card/50 backdrop-blur border-white/5 h-full transition-all active:scale-95 hover:border-amber-400/20">
        <div className="flex items-center gap-2 mb-3">
          <div className={`p-2 rounded-lg bg-white/5 ${iconColor}`}>
            <Icon className="w-4 h-4" />
          </div>
          <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
        </div>
        {loading ? (
          <div className="h-8 w-20 rounded-lg bg-white/5 animate-pulse mb-3" />
        ) : (
          <div className={`font-display font-bold text-white leading-tight mb-3 ${value.length > 10 ? "text-lg" : "text-2xl"}`}>{value}</div>
        )}
        <DetailsPill label={pillLabel} />
      </Card>
    </motion.div>
  );
}

// ── Bottom Sheet ──────────────────────────────────────────────────────────────
const openDashSheets = new Set<number>();
let nextDashSheetId = 0;

function syncDashNav() {
  const nav = document.getElementById("bottom-nav-root");
  if (!nav) return;
  nav.style.visibility = openDashSheets.size > 0 ? "hidden" : "";
}

function BottomSheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const sheetId = useRef(0);
  if (sheetId.current === 0) sheetId.current = ++nextDashSheetId;

  useEffect(() => {
    if (!open) return;
    openDashSheets.add(sheetId.current);
    syncDashNav();
    return () => {
      // Stay hidden while the sheet slides away. onExitComplete releases it.
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => () => {
    openDashSheets.delete(sheetId.current);
    syncDashNav();
  }, []);

  function releaseNav() {
    openDashSheets.delete(sheetId.current);
    syncDashNav();
  }

  return (
    <AnimatePresence onExitComplete={releaseNav}>
      {open && (
        <>
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            data-testid="dash-sheet-backdrop"
            className="fixed inset-0 bg-black/70 z-[60] backdrop-blur-sm" onClick={onClose} />
          <motion.div
            initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }}
            transition={{ type: "spring", damping: 32, stiffness: 320 }}
            data-testid="dash-bottom-sheet"
            className="fixed bottom-0 left-0 right-0 z-[61] bg-card border-t border-white/8 rounded-t-3xl max-h-[85vh] overflow-hidden flex flex-col"
          >
            <div className="flex justify-center pt-3 pb-1 shrink-0">
              <div className="w-10 h-1 rounded-full bg-white/20" />
            </div>
            {children}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

// ── Today Stats Modal ─────────────────────────────────────────────────────────
function TodayStatsModal({ open, onClose, total, completed, remaining, cancelled, durationMins }: {
  open: boolean; onClose: () => void;
  total: number; completed: number; remaining: number; cancelled: number; durationMins: number;
}) {
  const { lang } = useTranslation();
  const dh = Math.floor(durationMins / 60);
  const dm = durationMins % 60;
  const durStr = lang === "ru"
    ? (dh > 0 ? (dm > 0 ? `${dh} ч ${dm} мин` : `${dh} ч`) : `${dm} мин`)
    : (dh > 0 ? (dm > 0 ? `${dh} soat ${dm} daq` : `${dh} soat`) : `${dm} daq`);
  const metricCard =
    "rounded-2xl p-4 text-center min-h-[6.25rem] h-full flex flex-col items-center justify-center";
  const metricLabel = "text-xs mb-1 leading-snug";
  const metricValue = "font-bold text-2xl leading-tight";
  return (
    <BottomSheet open={open} onClose={onClose}>
      <div className="overflow-y-auto px-5 pb-8 pt-2">
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-base font-bold text-foreground">{pick(lang, "📊 Bugungi bronlar hisoboti", "📊 Отчёт по записям за сегодня")}</h2>
          <button onClick={onClose} className="p-2 rounded-xl hover:bg-white/8 text-muted-foreground transition-colors text-lg">✖</button>
        </div>
        <div className="bg-white/5 border border-white/8 rounded-2xl p-4 mb-3 text-center">
          <div className="text-xs text-muted-foreground mb-1">{pick(lang, "Jami bronlar", "Всего записей")}</div>
          <div className="font-bold text-3xl text-white">{countLabel(lang, total)}</div>
        </div>
        <div className="grid grid-cols-2 gap-3 mb-5">
          <div className={`${metricCard} bg-blue-500/8 border border-blue-500/20`}>
            <div className={`${metricLabel} text-blue-400 inline-flex items-center justify-center gap-1.5`}>
              <CheckCircle2 className="w-5 h-5 text-blue-400 stroke-[2.5] shrink-0" />
              <span>{pick(lang, "Tugallangan", "Завершено")}</span>
            </div>
            <div className={`${metricValue} text-blue-400`}>{countLabel(lang, completed)}</div>
          </div>
          <div className={`${metricCard} bg-green-500/8 border border-green-500/20`}>
            <div className={`${metricLabel} text-emerald-400 inline-flex items-center justify-center gap-1.5`}>
              <Calendar className="w-5 h-5 text-emerald-400 stroke-[2.5] shrink-0" />
              <span>{pick(lang, "Tasdiqlangan", "Подтверждено")}</span>
            </div>
            <div className={`${metricValue} text-emerald-400`}>{countLabel(lang, remaining)}</div>
          </div>
          <div className={`${metricCard} bg-red-500/8 border border-red-500/20`}>
            <div className={`${metricLabel} text-red-400 inline-flex items-center justify-center gap-1.5`}>
              <XCircle className="w-5 h-5 text-red-400 stroke-[2.5] shrink-0" />
              <span>{pick(lang, "Kelmadi & Bekor qilingan", "Не пришёл и отменено")}</span>
            </div>
            <div className={`${metricValue} text-red-400`}>{countLabel(lang, cancelled)}</div>
          </div>
          <div className={`${metricCard} bg-white/5 border border-white/8`}>
            <div className={`${metricLabel} text-slate-300 inline-flex items-center justify-center gap-1.5`}>
              <Timer className="w-5 h-5 text-slate-300 stroke-[2.5] shrink-0" />
              <span>{pick(lang, "Ishlangan vaqt", "Отработанное время")}</span>
            </div>
            <div className={`${metricValue} text-foreground`}>{durationMins > 0 ? durStr : "—"}</div>
          </div>
        </div>
        <button onClick={onClose} className="w-full py-3.5 rounded-2xl bg-primary/15 border border-primary/20 text-primary font-semibold text-sm">
          {pick(lang, "Tushunarli", "Понятно")}
        </button>
      </div>
    </BottomSheet>
  );
}

// ── Free Slot Modal ───────────────────────────────────────────────────────────
function FreeSlotModal({ open, onClose, slots, dayOff = false }: {
  open: boolean; onClose: () => void;
  slots: string[];
  dayOff?: boolean;
}) {
  const { lang } = useTranslation();
  const [period, setPeriod] = useState<SlotPeriod>("all");
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setPeriod("all");
    setPicked(null);
  }, [open]);

  const visible = filterSlotsByPeriod(slots, period);
  const shownCount = period === "all" ? slots.length : visible.length;

  return (
    <BottomSheet open={open} onClose={onClose}>
      <div className="overflow-y-auto px-5 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]" data-testid="free-slots-modal">
        <div className="flex items-center justify-between mb-1">
          <h2 className="text-base font-bold text-foreground">{pick(lang, "⏱ Bugungi bo'sh vaqtlar", "⏱ Свободное время сегодня")}</h2>
          <button onClick={onClose} className="p-2 rounded-xl hover:bg-white/8 text-muted-foreground transition-colors text-lg">✖</button>
        </div>
        {dayOff ? (
          <p className="text-sm text-foreground text-center py-10" data-testid="free-slots-day-off">
            {pick(lang, "Bugun dam olish kuni, bo'sh vaqtlar mavjud emas", "Сегодня выходной, свободного времени нет")}
          </p>
        ) : (
        <>
        <p className="text-xs text-muted-foreground mb-4" data-testid="free-slot-count">
          {pick(lang, `Jami ${shownCount} ta bo'sh slot mavjud`, `Всего свободных окон: ${shownCount}`)}
        </p>
        {slots.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground text-sm">{pick(lang, "Hozircha bo'sh vaqt yo'q 😔", "Свободного времени пока нет 😔")}</div>
        ) : (
          <>
            <SlotPeriodTabs value={period} onChange={setPeriod} lang={lang} />
            {visible.length === 0 ? (
              <p className="text-sm text-muted-foreground py-6 text-center">{pick(lang, "Bu vaqt oralig'ida bo'sh joy yo'q", "В этом промежутке свободных окон нет")}</p>
            ) : (
              <div className="flex flex-wrap gap-2" data-testid="free-slot-grid">
                {visible.map((slot) => (
                  <button
                    key={slot}
                    type="button"
                    data-testid={`free-slot-${slot}`}
                    onClick={() => setPicked(slot)}
                    className={`px-3 py-1.5 rounded-xl text-sm font-medium border transition-all tabular-nums ${
                      picked === slot
                        ? "border-primary/60 bg-primary/15 text-primary"
                        : "border-white/10 bg-background/40 text-muted-foreground hover:bg-white/5"
                    }`}
                  >
                    {slot}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        </>
        )}
        <div className="mt-5">
          <button onClick={onClose} className="w-full py-3.5 rounded-2xl bg-primary/15 border border-primary/20 text-primary font-semibold text-sm">
            {pick(lang, "Yopish", "Закрыть")}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}

// ── Individual Dashboard ──────────────────────────────────────────────────────
function IndividualDashboard() {
  const { t, lang } = useTranslation();
  const [, navigate] = useLocation();

  const { isLoading: statsLoading, refetch: refetchStats } = useGetDashboardStats();
  const { data: profile } = useGetProfile();
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);
  const today = tashkentClock(now).date;
  const { data: bookingsData, isLoading: bookingsLoading, refetch } = useListBookings({ date: today });

  // Refresh often and when the app comes back to the screen, so Telegram changes
  // (new, confirmed or cancelled bookings) show up without a reload.
  useEffect(() => {
    const refreshAll = () => {
      void refetch();
      void refetchStats();
    };
    const id = setInterval(refreshAll, 20_000);
    const onVisible = () => { if (document.visibilityState === "visible") refreshAll(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refetch, refetchStats]);

  const { toast } = useToast();
  const queryClient = useQueryClient();
  const updateBooking = useUpdateBooking();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedBooking, setSelectedBooking] = useState<Booking | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [showBronModal, setShowBronModal] = useState(false);
  const [showSlotModal, setShowSlotModal] = useState(false);
  const [isFinancialModalOpen, setIsFinancialModalOpen] = useState(false);
  const [noShowTarget, setNoShowTarget] = useState<Booking | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const bookingsListRef = useRef<HTMLDivElement>(null);
  const bookingItemRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Today's bookings — for stats, free-slot calc, and TodayStatsModal
  const bookings = bookingsData?.bookings ?? [];
  const todayRevenue = bookings
    .filter((b) => b.status === "completed")
    .reduce((sum, b) => sum + Number(b.price || 0), 0);

  const openBookings = bookings
    .filter((b) => isOpenBooking(b.status) && bookingDay(b.date) === today)
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
  // A confirmed visit waits for Keldi / Kelmadi after its end time.
  const awaitingClose = (b: Booking) => isOpenBooking(b.status) && visitHasEnded(b, now.getTime());
  const reviewBookings = openBookings
    .filter((b) => bookingDay(b.date) === today && awaitingClose(b))
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
  const upcomingBookings = openBookings
    .filter((b) => !awaitingClose(b))
    .slice(0, 10);

  // Today's upcoming only — used for "next booking" time calculation (same-day, time-based)
  const todayUpcoming = bookings
    .filter((b) => !isDroppedBooking(b.status) && b.status !== "completed")
    .sort((a, b) => a.startTime.localeCompare(b.startTime));

  // Compute free time windows from today's own working hours (per weekday) and bookings
  const extraProfile = (profile ?? {}) as ScheduleSource & {
    lunchBreakEnabled?: boolean;
    lunchBreakStart?: string | null;
    lunchBreakEnd?: string | null;
  };
  const todayHours = resolveDaySchedule(extraProfile, today);
  const workStart = toMins(todayHours.start);
  const workEnd   = toMins(todayHours.end);
  const todayBusy = bookings.filter(b => !isDroppedBooking(b.status));
  const isOffDay = !todayHours.enabled;
  const nowMins = tashkentClock(now).mins;
  // Same free-time rule as the (+) form for a 30-minute service: bookings, lunch,
  // buffer and times that have already passed today are all left out.
  const freeSlotList = isOffDay ? [] : generateSmartSlots({
    duration: 30,
    buffer: normalizeBuffer((profile as { bufferTime?: unknown } | undefined)?.bufferTime),
    rangeStart: workStart,
    rangeEnd: workEnd,
    bookings: bookingsToIntervals(
      bookings.filter((b) => b.status !== "cancelled" && b.status !== "auto_cancelled" && b.status !== "no_show"),
    ),
    fixedBreaks: lunchInterval(extraProfile),
    nowMins,
  });
  const freeSlots = freeSlotList.length;

  // The report tiles must add up to every booking made today.
  const reportStatus = (status: string) => status.trim().toLowerCase();
  const todayCompleted = bookings.filter((b) => reportStatus(b.status) === "completed").length;
  const todayRemaining = bookings.filter((b) => {
    const status = reportStatus(b.status);
    return status === "confirmed" || status === "pending" || status === "pending_action";
  }).length;
  const todayCancelled = bookings.filter((b) => {
    const status = reportStatus(b.status);
    return status === "no_show" || status === "cancelled" || status === "auto_cancelled";
  }).length;
  const todayTotal = todayCompleted + todayRemaining + todayCancelled;
  const todayDurMins = bookings
    .filter(b => b.status === "completed")
    .reduce((s, b) => s + toMins(b.endTime) - toMins(b.startTime), 0);

  const durationLabel = calcTotalDuration(todayUpcoming, lang);

  const hadCompletedToday = bookings.some((b) => reportStatus(b.status) === "completed");
  const emptyCopy = dashboardEmptyCopy(tashkentClock(now).mins, {
    enabled: todayHours.enabled,
    startMins: workStart,
    endMins: workEnd,
  }, lang);
  const { main: nextMain, sub: nextSub, nextId } = calcNextBookingInfo(upcomingBookings, now, {
    enabled: todayHours.enabled,
    startMins: workStart,
    endMins: workEnd,
  }, hadCompletedToday, lang);

  async function shareBookingLink() {
    const slug = profile?.username?.trim();
    if (!slug) {
      toast({ title: pick(lang, "Havola tayyor emas", "Ссылка ещё не готова"), description: pick(lang, "Avval sahifa manzilini saqlang", "Сначала сохраните адрес страницы") });
      return;
    }
    const url = `${APP_ORIGIN}/${slug}`;
    const shareData: ShareData = {
      title: pick(lang, "Onlayn bron qilish -", "Онлайн-запись -"),
      text: pick(lang, "Barbershopimizga onlayn bron qilish uchun ushbu havola orqali o'ting:", "Перейдите по ссылке, чтобы записаться онлайн:"),
      url,
    };
    if (canUseShare(shareData)) {
      try {
        await navigator.share(shareData);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
      return;
    }
    const copied = await copyText(url);
    toast(copied
      ? { title: pick(lang, "✅ Havola nusxalandi! Uni mijozga yuborishingiz mumkin.", "✅ Ссылка скопирована! Её можно отправить клиенту.") }
      : { title: pick(lang, "Nusxalanmadi", "Не скопировалось"), description: pick(lang, "Qayta urinib ko'ring", "Попробуйте ещё раз"), variant: "destructive" });
  }

  const handleScrollToNext = () => {
    if (!nextId) return;
    const el = bookingItemRefs.current[nextId];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      setFlashId(nextId);
      setTimeout(() => setFlashId(null), 1500);
    } else {
      bookingsListRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  async function markBookings(rows: Booking[], status: "completed" | "no_show") {
    if (rows.length === 0 || busyKey) return;
    const key = rows.length === 1 ? rows[0].id : "all";
    setBusyKey(key);
    try {
      await Promise.all(rows.map((row) => updateBooking.mutateAsync({
        bookingId: row.id,
        data: { status: status as "completed" },
      })));
      await Promise.all([
        refetch(),
        refetchStats(),
        queryClient.invalidateQueries({ queryKey: getListClientsQueryKey() }),
      ]);
      const sum = rows.reduce((total, row) => total + Number(row.price || 0), 0);
      if (status === "completed") {
        const allToday = rows.every((row) => bookingDay(row.date) === today);
        toast({
          title: rows.length > 1 ? pick(lang, "Barchasi bajarildi", "Все отмечены") : pick(lang, "✓ Keldi", "✓ Пришёл"),
          description: allToday
            ? pick(lang, `${moneyLabel(lang, sum)} bugungi daromadga qo'shildi`, `${moneyLabel(lang, sum)} добавлено в сегодняшний доход`)
            : pick(lang, `${moneyLabel(lang, sum)} bron sanasidagi daromadga qo'shildi`, `${moneyLabel(lang, sum)} добавлено в доход даты записи`),
        });
      } else {
        toast({ title: pick(lang, "Kelmadi", "Не пришёл"), description: pick(lang, "Bu bron daromadga qo'shilmadi", "Эта запись не добавлена в доход") });
      }
    } catch {
      toast({ title: pick(lang, "Saqlanmadi", "Не сохранилось"), description: pick(lang, "Qayta urinib ko'ring", "Попробуйте ещё раз"), variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <>
      {/* Stats grid */}
      <div className="grid grid-cols-2 gap-3 mb-8">
        {/* Card 1: Bugungi bronlar */}
        <InteractiveCard
          label={pick(lang, "Bugungi bronlar", "Записи на сегодня")}
          value={todayBusy.length === 0 ? "—" : countLabel(lang, todayBusy.length)}
          pillLabel={pick(lang, "Tafsilotlar", "Подробнее")}
          icon={CalendarDays}
          iconColor="text-amber-400"
          loading={bookingsLoading}
          delay={0}
          onClick={() => setShowBronModal(true)}
        />

        {/* Card 2: Bugungi daromad */}
        <StatCard
          label={pick(lang, "Bugungi daromad", "Доход за сегодня")}
          value={bookingsLoading ? "..." : todayRevenue === 0 ? "—" : moneyLabel(lang, todayRevenue)}
          pillLabel={pick(lang, "Tafsilotlar", "Подробнее")}
          icon={Wallet}
          iconColor="text-emerald-400"
          loading={bookingsLoading}
          delay={0.05}
          testId="revenue-details"
          onClick={() => setIsFinancialModalOpen(true)}
        />

        {/* Card 3: Bo'sh joylar */}
        <InteractiveCard
          label={pick(lang, "Bo'sh joylar", "Свободные окна")}
          value={isOffDay ? pick(lang, "Dam olish kuni", "Выходной") : countLabel(lang, freeSlots)}
          pillLabel={pick(lang, "Ko'rish", "Смотреть")}
          icon={Timer}
          iconColor="text-blue-400"
          loading={statsLoading || bookingsLoading}
          delay={0.1}
          onClick={() => setShowSlotModal(true)}
        />

        {/* Card 4: Keyingi bron */}
        <StatCard
          label={pick(lang, "Keyingi bron", "Следующая запись")}
          value={nextMain}
          subtext={nextSub || undefined}
          icon={Clock}
          iconColor="text-purple-400"
          delay={0.15}
          testId="next-booking-card"
          onClick={nextId ? handleScrollToNext : undefined}
        />
      </div>

      {bookingsLoading ? (
        <BookingRowsSkeleton />
      ) : (
        <div ref={bookingsListRef} className="space-y-8">
          {upcomingBookings.length > 0 && (
            <section data-testid="upcoming-feed">
              <h2 className="text-lg font-bold text-foreground mb-4">{t("dash.recent_bookings")}</h2>
              <div className="space-y-2">
                {upcomingBookings.map((b) => {
                  const look = bookingLook(b, now.getTime());
                  const botGap = showsBotGap(b);
                  return (
                  <motion.div
                    key={b.id}
                    ref={(el) => { bookingItemRefs.current[b.id] = el; }}
                    initial={{ opacity: 0, x: -8 }}
                    animate={{ opacity: 1, x: 0 }}
                    onClick={() => setSelectedBooking(b)}
                  >
                    <Card
                      className={`px-4 py-3 bg-card border-white/5 flex items-center gap-4 cursor-pointer hover:border-primary/30 hover:bg-primary/5 transition-all active:scale-[0.98] ${
                        flashId === b.id ? "border-primary/60 bg-primary/10 scale-[1.02]" : ""
                      }`}
                    >
                      <div className={`w-14 h-12 rounded-xl flex items-center justify-center font-bold flex-shrink-0 ${look.badge} ${botGap ? "ring-2 ring-primary" : ""}`}>
                        <span className="text-sm whitespace-nowrap">{b.startTime.slice(0, 5)}</span>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1 min-w-0">
                          <span className="font-semibold text-foreground truncate">{b.clientName}</span>
                          <BotUnlinkedBang show={botGap} />
                        </div>
                        <div className="text-xs text-muted-foreground truncate">
                          {serviceNames(b.serviceName).join(", ") || t("dash.service_fallback")}
                        </div>
                        <BookingNoteBadge note={noteFromBooking(b)} />
                      </div>
                      <div className="text-right flex-shrink-0 flex flex-col items-end gap-1">
                        <div className={`text-sm font-semibold ${look.price}`}>{moneyLabel(lang, Number(b.price) || 0)}</div>
                        <BookingStatusBadge booking={b} now={now.getTime()} />
                      </div>
                    </Card>
                  </motion.div>
                  );
                })}
              </div>
            </section>
          )}

          {reviewBookings.length > 0 && (
            <section data-testid="review-feed">
              <h2 className="text-lg font-bold text-foreground mb-4">{pick(lang, "⚠️ Yakunlash kutilmoqda", "⚠️ Ждёт завершения")}</h2>
              <div className="space-y-2">
                {reviewBookings.map((b) => {
                  const botGap = showsBotGap(b);
                  return (
                  <Card key={b.id} className="relative bg-card border-white/5 overflow-hidden">
                    <span className="absolute left-0 top-0 bottom-0 w-0.5 bg-amber-400/80" aria-hidden />
                    <button type="button" onClick={() => setSelectedBooking(b)} className="w-full px-4 py-3 flex items-center gap-4 text-left">
                      <div className={`w-14 h-12 rounded-xl bg-primary/10 flex items-center justify-center text-primary font-bold flex-shrink-0 ${botGap ? "ring-2 ring-primary" : ""}`}>
                        <span className="text-sm whitespace-nowrap">{b.startTime.slice(0, 5)}</span>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1 min-w-0">
                          <div className="font-semibold text-foreground truncate">{b.clientName}</div>
                          <BotUnlinkedBang show={botGap} />
                        </div>
                        <div className="text-xs text-muted-foreground truncate">
                          {serviceNames(b.serviceName).join(", ") || t("dash.service_fallback")}
                        </div>
                        <BookingNoteBadge note={noteFromBooking(b)} />
                      </div>
                      <div className="text-right flex-shrink-0 flex flex-col items-end gap-1">
                        <div className="text-sm font-semibold text-yellow-500">{moneyLabel(lang, Number(b.price) || 0)}</div>
                        <BookingStatusBadge booking={b} now={now.getTime()} />
                      </div>
                    </button>
                    <p className="px-4 pb-2 text-xs text-muted-foreground leading-snug">
                      {pick(lang, "⚠️ Holati belgilanmaguncha daromadga qoʻshilmaydi", "⚠️ Пока статус не отмечен, в доход не входит")}
                    </p>
                    <div className="flex gap-1.5 px-4 pb-3">
                      <button
                        type="button"
                        data-testid={`kelmadi-${b.id}`}
                        disabled={busyKey !== null}
                        onClick={() => setNoShowTarget(b)}
                        className="flex flex-1 h-8 items-center justify-center gap-1 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-xs font-semibold disabled:opacity-40"
                      ><XCircle className="h-3.5 w-3.5 shrink-0" />{pick(lang, "Kelmadi", "Не пришёл")}</button>
                      <button
                        type="button"
                        data-testid={`keldi-${b.id}`}
                        disabled={busyKey !== null}
                        onClick={() => void markBookings([b], "completed")}
                        className="flex flex-1 h-8 items-center justify-center gap-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-semibold disabled:opacity-40"
                      ><CheckCircle2 className="h-3.5 w-3.5 shrink-0" />{pick(lang, "Keldi", "Пришёл")}</button>
                    </div>
                  </Card>
                  );
                })}
              </div>
            </section>
          )}

          {upcomingBookings.length === 0 && (reviewBookings.length === 0 || isOffDay) && (
            <div data-testid="dashboard-empty" data-empty-phase={emptyCopy.phase} className="px-1 pt-2 text-center">
              <div className="mx-auto mb-3.5 flex h-14 w-14 items-center justify-center rounded-2xl bg-white/5 text-muted-foreground/70">
                <Calendar className="h-6 w-6" strokeWidth={1.8} />
              </div>
              <p className="mx-auto max-w-[280px] text-base font-semibold leading-snug text-foreground">
                {emptyCopy.title}
              </p>
              <p className="mx-auto mt-1.5 max-w-[280px] text-[13px] leading-relaxed text-muted-foreground/70">
                {emptyCopy.subtitle}
              </p>
              {emptyCopy.showActions && (
                <div className="mt-4 grid grid-cols-2 gap-2" data-testid="empty-actions">
                  <button
                    type="button"
                    data-testid="share-booking-link"
                    onClick={() => { void shareBookingLink(); }}
                    className="h-11 rounded-xl border border-white/10 bg-white/5 text-[13px] font-semibold text-foreground"
                  >
                    {pick(lang, "🔗 Havolani ulashish", "🔗 Поделиться ссылкой")}
                  </button>
                  <button
                    type="button"
                    data-testid="empty-add-booking"
                    onClick={() => setAddOpen(true)}
                    className="h-11 rounded-xl border border-primary/30 bg-primary/15 text-[13px] font-semibold text-primary"
                  >
                    {pick(lang, "➕ Bron qo'shish", "➕ Добавить запись")}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Booking detail modal */}
      <AnimatePresence>
        {selectedBooking && (
          <BookingDetailModal
            booking={selectedBooking}
            onClose={() => setSelectedBooking(null)}
            onRefetch={() => { void refetch(); }}
            onRefetchStats={refetchStats}
          />
        )}
      </AnimatePresence>

      {/* Today stats bottom sheet */}
      <TodayStatsModal
        open={showBronModal}
        onClose={() => setShowBronModal(false)}
        total={todayTotal}
        completed={todayCompleted}
        remaining={todayRemaining}
        cancelled={todayCancelled}
        durationMins={todayDurMins}
      />

      {/* Free slots bottom sheet */}
      <FreeSlotModal
        open={showSlotModal}
        onClose={() => setShowSlotModal(false)}
        slots={freeSlotList}
        dayOff={isOffDay}
      />

      <BookingFlowDialog open={addOpen} onOpenChange={setAddOpen} />

      <NoShowConfirmModal
        open={!!noShowTarget}
        busy={busyKey !== null}
        onCancel={() => setNoShowTarget(null)}
        onConfirm={() => {
          if (!noShowTarget) return;
          const row = noShowTarget;
          setNoShowTarget(null);
          void markBookings([row], "no_show");
        }}
      />

      <AnimatePresence>
        {isFinancialModalOpen && (
          <IncomeAnalyticsSheet
            key="moliya"
            onClose={() => setIsFinancialModalOpen(false)}
          />
        )}
      </AnimatePresence>
    </>
  );
}

// ── Team Dashboard ────────────────────────────────────────────────────────────
function TeamDashboard() {
  const { t } = useTranslation();
  const { data: stats, isLoading: statsLoading } = useGetDashboardStats();

  const activeBarbers = TEAM_BARBERS.filter((b) => b.active);
  const busyBarbers  = activeBarbers.filter((b) => b.bookings > 0).length;
  const freeBarbers  = activeBarbers.filter((b) => b.bookings === 0).length;

  return (
    <>
      {/* Stats grid */}
      <div className="grid grid-cols-2 gap-3 mb-8">
        <StatCard
          label={t("dash.team_bookings")}
          value={stats?.todayBookings ?? 0}
          icon={CalendarDays}
          iconColor="text-amber-400"
          loading={statsLoading}
          delay={0}
        />
        <StatCard
          label={t("dash.team_revenue")}
          value={`${(stats?.todayRevenue ?? 0).toLocaleString()} so'm`}
          icon={Wallet}
          iconColor="text-emerald-400"
          loading={statsLoading}
          delay={0.05}
        />
        <StatCard
          label={t("dash.busy_slots")}
          value={busyBarbers}
          icon={HardHat}
          iconColor="text-orange-400"
          delay={0.1}
        />
        <StatCard
          label={t("dash.active_barbers")}
          value={freeBarbers}
          icon={Armchair}
          iconColor="text-blue-400"
          delay={0.15}
        />
      </div>

      {/* Team status list */}
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.2 }}
        className="mb-8"
      >
        <h2 className="text-lg font-bold text-foreground mb-4">{t("dash.barber_status")}</h2>
        <div className="space-y-2">
          {TEAM_BARBERS.map((barber) => (
            <Link key={barber.id} href={`/calendar?barber=${barber.id}`}>
              <Card className="px-4 py-3 bg-card border-white/5 flex items-center gap-3 hover:border-primary/30 hover:bg-primary/5 transition-all cursor-pointer">
                <div
                  className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
                    !barber.active ? "bg-white/20" : barber.bookings > 0 ? "bg-red-500" : "bg-green-500"
                  }`}
                />
                <div className="flex-1 min-w-0">
                  <span className="font-medium text-foreground text-sm">{barber.name}</span>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <span className="text-xs text-muted-foreground">
                    {barber.bookings > 0 ? `${barber.bookings} ${t("dash.bookings_unit")}` : ""}
                  </span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                      !barber.active
                        ? "bg-white/10 text-white/40"
                        : barber.bookings > 0
                        ? "bg-red-500/10 text-red-500"
                        : "bg-green-500/10 text-green-500"
                    }`}
                  >
                    {!barber.active ? t("dash.day_off") : barber.bookings > 0 ? t("dash.busy") : t("dash.free")}
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-muted-foreground/40" />
                </div>
              </Card>
            </Link>
          ))}
        </div>
      </motion.div>

      {/* Upcoming team bookings */}
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.3 }}
      >
        <h2 className="text-lg font-bold text-foreground mb-4">{t("dash.recent_bookings")}</h2>
        <div className="space-y-2">
          {MOCK_TEAM_BOOKINGS.map((b) => (
            <Card
              key={b.id}
              className="px-4 py-3 bg-card border-white/5 flex items-center gap-3 hover:border-white/10 transition-colors"
            >
              <div className="w-14 h-11 rounded-xl bg-primary/10 flex items-center justify-center text-primary font-bold text-sm flex-shrink-0">
                <span className="whitespace-nowrap">{b.time}</span>
              </div>
              <div className="flex-1 min-w-0">
                <div className="font-semibold text-foreground text-sm truncate">{b.client}</div>
                <div className="text-xs text-muted-foreground truncate">
                  {b.service}
                  {" · "}
                  <span className="text-primary/70">{b.barber}</span>
                </div>
              </div>
            </Card>
          ))}
        </div>
      </motion.div>
    </>
  );
}

function ProfileEntry({ entry, onDone }: { entry: string; onDone: () => void }) {
  const [, navigate] = useLocation();
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const gate = new URLSearchParams(window.location.search).get("gate") === "1";
        const res = await fetch("/api/auth/entry", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ entry, respectSignOut: gate }),
        });
        const data = await res.json().catch(() => null) as { token?: string; user?: unknown; error?: string } | null;
        if (!res.ok || !data?.token || !data?.user) {
          if (!cancelled) navigate(entryFailurePath(data?.error));
          return;
        }
        if (cancelled) return;
        localStorage.setItem("barber_token", data.token);
        localStorage.setItem("barber_user", JSON.stringify(data.user));
        // The Telegram link opens the account. It must not resume an old setup.
        localStorage.removeItem(ONBOARDING_PENDING_KEY);
        const stay = new URLSearchParams(window.location.search).get("bot") === "ulandi"
          ? "/dashboard?bot=ulandi"
          : "/dashboard";
        window.history.replaceState({}, "", stay);
        onDone();
      } catch {
        if (!cancelled) navigate("/register");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entry, navigate]); // onDone is only used after a successful open
  return <DashboardSkeleton />;
}

// ── Main Dashboard ────────────────────────────────────────────────────────────
export default function Dashboard() {
  const entry = new URLSearchParams(window.location.search).get("entry");
  const [opened, setOpened] = useState(!entry);
  if (!opened && entry) {
    return <ProfileEntry entry={entry} onDone={() => setOpened(true)} />;
  }
  return <DashboardScreen />;
}

function WelcomeNote() {
  const { lang } = useTranslation();
  const [phase, setPhase] = useState<"in" | "out" | "off">("off");

  useEffect(() => {
    if (localStorage.getItem(ONBOARDING_GREET_KEY) !== "1") return;
    localStorage.removeItem(ONBOARDING_GREET_KEY);
    setPhase("in");
    const fade = window.setTimeout(() => setPhase("out"), 3000);
    const gone = window.setTimeout(() => setPhase("off"), 3400);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(gone);
    };
  }, []);

  if (phase === "off") return null;
  return (
    <>
      <div className={`transition-[height] duration-300 ${phase === "in" ? "h-16" : "h-0"}`} />
      <div
        className={`fixed top-4 left-1/2 z-[60] w-[min(92vw,22rem)] -translate-x-1/2 rounded-2xl border border-[#F5B82E]/50 bg-zinc-900 px-4 py-3 text-center text-sm font-medium leading-snug text-foreground shadow-lg transition-opacity duration-300 ${phase === "in" ? "opacity-100" : "opacity-0"}`}
      >
        {pick(lang, "Xush kelibsiz, hisobingiz muvaffaqiyatli ochildi 🎉", "Добро пожаловать, ваш аккаунт успешно открыт 🎉")}
      </div>
    </>
  );
}

function BotMissingCard({ userId }: { userId: string }) {
  const { t } = useTranslation();
  return (
    <div className="mb-6 rounded-2xl border border-white/10 bg-card px-4 py-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <TriangleAlert className="h-5 w-5 shrink-0 text-primary" aria-hidden />
          <p className="text-[15px] font-semibold text-foreground">{t("dash.bot.title")}</p>
        </div>
        <button
          type="button"
          onClick={() => openBarberBot(userId)}
          className="h-9 shrink-0 rounded-xl bg-primary px-4 text-[15px] font-semibold text-black"
        >
          {t("dash.bot.action")}
        </button>
      </div>
      <p className="mt-2 text-sm text-muted-foreground">{t("dash.bot.body")}</p>
    </div>
  );
}

function BotReturnNote() {
  const [show, setShow] = useState(() => {
    try {
      if (localStorage.getItem("zumio_dash_hello_seen") === "1") return false;
      if (sessionStorage.getItem("zumio_show_bot_toast") === "1") return true;
      return new URLSearchParams(window.location.search).get("bot") === "ulandi";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (!show) return;
    try {
      localStorage.setItem("zumio_dash_hello_seen", "1");
      sessionStorage.removeItem("zumio_show_bot_toast");
    } catch { /* storage can be blocked */ }
    const hide = window.setTimeout(() => setShow(false), 5000);
    return () => window.clearTimeout(hide);
  }, [show]);

  if (!show) return null;
  return (
    <div className="mb-4 rounded-2xl border border-[#F5B82E]/50 bg-zinc-900 px-4 py-3 text-center text-sm font-medium leading-snug text-white shadow-lg">
      Telegram bot muvaffaqiyatli ulandi ✅
    </div>
  );
}

function DashboardScreen() {
  const { t, lang } = useTranslation();
  const { user, isLoading } = useAuth();

  if (isLoading || !user) {
    return <DashboardSkeleton />;
  }

  const isTeam = user.mode === "team";
  const dateStr = formatDateLocale(lang);
  const activeCount = TEAM_BARBERS.filter((b) => b.active).length;

  return (
    <Layout>
      <WelcomeNote />
      <BotReturnNote />
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        className="mb-4"
      >
        <h1 className="text-2xl font-display font-bold text-foreground">
          {isTeam ? t("nav.calendar.team") : t("nav.dashboard")}
        </h1>
        <p className="text-muted-foreground text-sm mt-0.5">{dateStr}</p>
        {isTeam && (
          <p className="text-xs text-emerald-400 mt-1 font-medium">
            {dateStr.split(",")[0]}: {activeCount} {t("dash.masters_working")}
          </p>
        )}
      </motion.div>

      {user.telegramVerified !== true && <BotMissingCard userId={user.id} />}

      {isTeam ? <TeamDashboard /> : <IndividualDashboard />}
    </Layout>
  );
}
