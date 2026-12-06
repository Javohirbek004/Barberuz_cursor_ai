import "leaflet/dist/leaflet.css";
import { useState, useRef, useEffect, useCallback, type ReactNode } from "react";
import { APP_ORIGIN } from "@/lib/config";
import { useBotUsername } from "@/lib/bot-link";
import { useTranslation } from "@/i18n/LanguageContext";
import { moneyLabel, pick, weekdayNames } from "@/i18n/pick";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { PageLinkPanel } from "@/components/PageLinkPanel";
import { PageTabs } from "@/components/PageTabs";
import { SpecialtyTags, SPECIALTY_PILL_CLASS, SpecialtyTagScroller } from "@/components/SpecialtyTags";
import {
  parseSpecializations,
  formatSpecialtyTag,
  stripLeadingEmoji,
  startsWithEmoji,
  leadingEmoji,
  specialtyDisplayIcon,
  DEFAULT_SPECIALTY_EMOJI,
  MAX_SPECIALTY_TAGS,
  SPECIALTY_QUICK_EMOJIS,
} from "@/lib/specializations";
import { categoryLabel, getCategoryIcon } from "@/lib/category-icon";
import { BufferTimeField } from "@/components/BufferTimeField";
import { mergeScheduleFromDayChips, normalizeBuffer, readOpenDaysShort } from "@/lib/schedule";
import { ServiceForm } from "@/components/ServiceForm";
import type { ServiceFormData } from "@/components/ServiceForm";
import {
  useListCategories,
  useCreateCategory,
  useUpdateCategory,
  useDeleteCategory,
  useSeedCategories,
  type ServiceCategory,
} from "@/hooks/useCategories";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { ONBOARDING_READY_KEY } from "@/lib/onboarding";
import { advancePageTour } from "@/lib/page-tour";
import { usePageTour } from "@/components/PageTour";
import { Layout } from "@/components/Layout";
import { FormSkeleton } from "@/components/PageSkeletons";
import { useLocation } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import {
  ChevronLeft, Check, Eye, ArrowRight,
  Plus, X, Pencil, Trash2, Clock, MapPin,
  Instagram, Camera, ArrowLeft, ExternalLink, Send, Tag,
  Navigation, Save, Phone, Star,
} from "lucide-react";

// ──────────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────────

type Tab = "asosiy" | "xizmatlar" | "qr";

export interface ProfileData {
  name: string;
  pageName: string;
  brandName: string;
  bio: string;
  speciality: string[];
  phone: string;
  phoneVisible: boolean;
  address: string;
  mapLink: string;
  latitude: string;
  longitude: string;
  workDays: string[];   // ["mon","tue",...] — stored in scheduleJson
  workStart: string;
  workEnd: string;
  lunchEnabled: boolean;
  lunchStart: string;
  lunchEnd: string;
  /** Preparation gap after every service (minutes). Same value as settings/profile. */
  bufferTime: number;
  /** Raw stored schedule + the hours it was loaded with, so per-day hours are never lost on save. */
  scheduleJson: string;
  baseWorkStart: string;
  baseWorkEnd: string;
  telegram: string;     // read-only (from Telegram verification)
  instagram: string;
  avatarUrl: string;
  galleryImages: string[];
}

export interface ServiceItem {
  id: string;
  category: string;
  categoryId: string | null;
  name: string;
  duration: number;
  price: number;
  description: string;
  isActive?: boolean;
  imageUrl?: string;
  comboIds?: string[];
  comboPrice?: number;
}

interface BarberSlot {
  id: string;
  name: string;
  daraja: "oddiy" | "top" | "senior";
  speciality: string[];
  busy: { start: string; duration: number }[];
}

// ──────────────────────────────────────────────────────────────────────────────
// Constants
// ──────────────────────────────────────────────────────────────────────────────

const DAYS = [
  { key: "mon", label: "Du" },
  { key: "tue", label: "Se" },
  { key: "wed", label: "Ch" },
  { key: "thu", label: "Pa" },
  { key: "fri", label: "Ju" },
  { key: "sat", label: "Sh" },
  { key: "sun", label: "Ya" },
];

const DEFAULT_CATS: { id: string; label: string }[] = [
  { id: "all", label: "Hammasi" },
  { id: "soch", label: "✂️ Soch" },
  { id: "soqol", label: "🪒 Soqol" },
  { id: "bolalar", label: "👦 Bolalar" },
  { id: "vip", label: "💎 VIP" },
];

const TEAM_BARBERS: BarberSlot[] = [
  {
    id: "sardor", name: "Sardor", daraja: "top", speciality: ["Fade", "Soqol"],
    busy: [{ start: "09:00", duration: 45 }, { start: "11:00", duration: 60 }, { start: "14:00", duration: 45 }],
  },
  {
    id: "jamshid", name: "Jamshid", daraja: "oddiy", speciality: ["Klassik", "Bolalar"],
    busy: [{ start: "10:00", duration: 30 }, { start: "13:00", duration: 60 }],
  },
];

const SOLO_BUSY = [
  { start: "09:30", duration: 45 }, { start: "11:00", duration: 30 },
  { start: "14:00", duration: 60 }, { start: "17:30", duration: 45 },
];

const EMPTY_PROFILE: ProfileData = {
  name: "", pageName: "", brandName: "", bio: "", speciality: [],
  phone: "", phoneVisible: true, address: "", mapLink: "", latitude: "", longitude: "",
  workDays: [], workStart: "09:00", workEnd: "20:00",
  lunchEnabled: false, lunchStart: "13:00", lunchEnd: "14:00",
  bufferTime: 10, scheduleJson: "", baseWorkStart: "09:00", baseWorkEnd: "20:00",
  telegram: "", instagram: "", avatarUrl: "", galleryImages: [],
};

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function toMins(t: string) {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}
function fmtTime(n: number) {
  return `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
}
function serviceTime(n: number, lang: string) {
  if (lang !== "ru") return formatDur(n);
  if (n < 60) return `${n} мин`;
  const h = Math.floor(n / 60), m = n % 60;
  return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
}
function formatDur(n: number) {
  if (n < 60) return `${n} min`;
  const h = Math.floor(n / 60), m = n % 60;
  return m > 0 ? `${h}s ${m}m` : `${h} soat`;
}
function formatPrice(n: number) { return n.toLocaleString("uz-UZ") + " so'm"; }
function formatPriceShort(n: number) { return n >= 1000 ? (n / 1000).toFixed(0) + "k" : String(n); }

function generateSlots(duration: number, busy: { start: string; duration: number }[]) {
  const START = 9 * 60, END = 20 * 60;
  const slots: string[] = [];
  for (let t = START; t + duration <= END; t += 30) {
    const end = t + duration;
    if (!busy.some(b => { const bs = toMins(b.start), be = bs + b.duration; return t < be && end > bs; })) {
      slots.push(fmtTime(t));
    }
  }
  return slots;
}

const DARAJA_LABEL: Record<string, string> = { oddiy: "Barber", top: "🔥 Top", senior: "💎 Senior" };
const DARAJA_CLS: Record<string, string> = {
  oddiy: "bg-white/8 text-muted-foreground",
  top: "bg-amber-500/20 text-amber-400",
  senior: "bg-red-500/15 text-red-400",
};

const BARBER_COLORS = [
  "from-primary/40 to-primary/15 text-primary",
  "from-amber-500/40 to-amber-500/15 text-amber-400",
  "from-emerald-500/40 to-emerald-500/15 text-emerald-400",
  "from-violet-500/40 to-violet-500/15 text-violet-400",
];

function BarbAvatar({ barber, size = "md" }: { barber: BarberSlot; size?: "sm" | "md" | "lg" }) {
  const c = BARBER_COLORS[barber.name.charCodeAt(0) % BARBER_COLORS.length];
  const sz = size === "sm" ? "w-10 h-10 text-base" : size === "lg" ? "w-16 h-16 text-2xl" : "w-12 h-12 text-lg";
  return (
    <div className={`${sz} rounded-full bg-gradient-to-br border-2 border-white/15 flex items-center justify-center font-bold uppercase shrink-0 ${c}`}>
      {barber.name.charAt(0)}
    </div>
  );
}

function serviceIcon(s: { category?: string | null; name?: string | null }) {
  return getCategoryIcon([s.category, s.name].filter(Boolean).join(" "));
}

function getToken() { return localStorage.getItem("barber_token") || ""; }

async function apiGet(path: string) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return res.json();
}
async function apiPut(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let code = "";
    try { code = String((await res.json())?.error || ""); } catch { /* empty body */ }
    throw new Error(code || `PUT ${path} failed: ${res.status}`);
  }
  return res.json();
}
async function apiPost(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${path} failed: ${res.status}`);
  return res.json();
}
async function apiDelete(path: string) {
  const res = await fetch(path, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) throw new Error(`DELETE ${path} failed: ${res.status}`);
  return res.json();
}

function apiToProfile(api: Record<string, unknown>): ProfileData {
  let galleryImages: string[] = [];
  try { galleryImages = JSON.parse((api.galleryImages as string) || "[]"); } catch {}
  const speciality = parseSpecializations(api.specializations as string | null | undefined);
  const workDays: string[] = readOpenDaysShort((api.scheduleJson as string) || "");
  const workStart = (api.workingHoursStart as string) || "09:00";
  const workEnd = (api.workingHoursEnd as string) || "20:00";
  return {
    name: (api.name as string) || "",
    pageName: typeof api.pageName === "string" ? api.pageName : ((api.name as string) || ""),
    brandName: (api.brandName as string) || "",
    bio: (api.bio as string) || "",
    speciality,
    phone: (api.phone as string) || "",
    phoneVisible: api.phoneVisible !== false,
    address: (api.address as string) || "",
    mapLink: (api.mapLink as string) || "",
    latitude: (api.latitude as string) || "",
    longitude: (api.longitude as string) || "",
    workDays,
    workStart,
    workEnd,
    lunchEnabled: !!(api.lunchBreakEnabled),
    lunchStart: (api.lunchBreakStart as string) || "13:00",
    lunchEnd: (api.lunchBreakEnd as string) || "14:00",
    bufferTime: normalizeBuffer(api.bufferTime),
    scheduleJson: (api.scheduleJson as string) || "",
    baseWorkStart: workStart,
    baseWorkEnd: workEnd,
    telegram: (api.telegramUsername as string) || "",
    instagram: (api.instagram as string) || "",
    avatarUrl: (api.avatarUrl as string) || "",
    galleryImages,
  };
}

function safeUrl(url: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function profileToApi(p: ProfileData) {
  return {
    pageName: p.pageName,
    brandName: p.brandName || null,
    bio: p.bio,
    specializations: JSON.stringify(p.speciality.map((tag) => formatSpecialtyTag(tag))),
    workingHoursStart: p.workStart,
    workingHoursEnd: p.workEnd,
    lunchBreakEnabled: p.lunchEnabled,
    lunchBreakStart: p.lunchStart,
    lunchBreakEnd: p.lunchEnd,
    bufferTime: p.bufferTime,
    scheduleJson: mergeScheduleFromDayChips({
      currentJson: p.scheduleJson,
      workDays: p.workDays,
      workStart: p.workStart,
      workEnd: p.workEnd,
      baseStart: p.baseWorkStart,
      baseEnd: p.baseWorkEnd,
    }),
    address: p.address,
    mapLink: safeUrl(p.mapLink) ?? "",
    latitude: p.latitude || null,
    longitude: p.longitude || null,
    phone: p.phone.trim() ? p.phone.trim() : null,
    phoneVisible: p.phoneVisible,
    instagram: p.instagram.replace(/^@+/, ""),
    avatarUrl: p.avatarUrl,
    galleryImages: JSON.stringify(p.galleryImages),
  };
}

function apiToService(s: Record<string, unknown>): ServiceItem {
  return {
    id: s.id as string,
    name: s.name as string,
    category: (s.category as string) || (s.name as string) || "",
    categoryId: (s.categoryId as string | null) ?? null,
    isActive: s.isActive !== false,
    duration: s.duration as number,
    price: Number(s.price),
    description: "",
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// GALLERY STRIP EDIT — page-level, always visible above tabs
// ──────────────────────────────────────────────────────────────────────────────

function GalleryStripEdit({
  images,
  onChange,
}: {
  images: string[];
  onChange: (imgs: string[]) => void;
}) {
  const { lang } = useTranslation();
  const fileRef = useRef<HTMLInputElement>(null);

  function handleAdd(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || images.length >= 5) return;
    const reader = new FileReader();
    reader.onload = ev => onChange([...images, ev.target?.result as string]);
    reader.readAsDataURL(file);
    e.target.value = "";
  }

  return (
    <div className="space-y-2 mb-4">
      <div className="flex items-center justify-between px-0">
        <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          {pick(lang, "Galereya (1–5 rasm)", "Галерея (1–5 фото)")}
        </span>
        <span className="text-xs text-muted-foreground/50">{images.length}/5</span>
      </div>

      {images.length === 0 ? (
        <button
          onClick={() => fileRef.current?.click()}
          className="w-full h-28 rounded-2xl border border-dashed border-white/15 flex flex-col items-center justify-center gap-2 text-muted-foreground hover:border-white/30 hover:text-foreground transition-all"
        >
          <Camera className="w-5 h-5" />
          <span className="text-xs">{pick(lang, "Rasm qo'shish", "Добавить фото")}</span>
          <span className="text-[10px] text-muted-foreground/40">{pick(lang, "Birinchi rasm muqova bo'ladi", "Первое фото станет обложкой")}</span>
        </button>
      ) : (
        <div className="overflow-x-auto scrollbar-hide">
          <div className="flex gap-2.5 pb-1">
            {images.map((src, i) => (
              <div key={i} className="relative shrink-0">
                <div className="w-36 h-28 rounded-2xl overflow-hidden border border-white/12">
                  <img src={src} className="w-full h-full object-cover" alt="" />
                </div>
                {/* O'chirish tugmasi */}
                <button
                  onClick={() => onChange(images.filter((_, j) => j !== i))}
                  className="absolute top-1.5 right-1.5 w-6 h-6 bg-black/60 backdrop-blur-sm rounded-full flex items-center justify-center hover:bg-black/80 transition-colors"
                >
                  <X className="w-3 h-3 text-white" />
                </button>
                {/* Muqova badge yoki "Muqova qilish" tugmasi */}
                {i === 0 ? (
                  <div className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 bg-primary/90 text-black text-[9px] font-bold rounded-full flex items-center gap-0.5">
                    <Star className="w-2.5 h-2.5 fill-black" />
                    {pick(lang, "Muqova", "Обложка")}
                  </div>
                ) : (
                  <button
                    onClick={() => onChange([images[i], ...images.filter((_, j) => j !== i)])}
                    className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 bg-black/60 backdrop-blur-sm text-white/80 text-[9px] font-medium rounded-full flex items-center gap-0.5 hover:bg-black/80 hover:text-white transition-colors"
                  >
                    <Star className="w-2.5 h-2.5" />
                    {pick(lang, "Muqova qilish", "Сделать обложкой")}
                  </button>
                )}
              </div>
            ))}
            {images.length < 5 && (
              <button
                onClick={() => fileRef.current?.click()}
                className="shrink-0 w-28 h-28 rounded-2xl border border-dashed border-white/20 flex flex-col items-center justify-center gap-1.5 text-muted-foreground hover:border-white/40 hover:text-foreground transition-all"
              >
                <Camera className="w-5 h-5" />
                <span className="text-[10px]">{pick(lang, "+ Rasm", "+ Фото")}</span>
              </button>
            )}
          </div>
        </div>
      )}
      <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleAdd} />
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// COMPLETION BAR — page-level
// ──────────────────────────────────────────────────────────────────────────────

function completionChecks(profile: ProfileData, lang: string) {
  return [
    { label: pick(lang, "Ism", "Имя"), done: !!profile.name },
    { label: pick(lang, "Bio (10+)", "Описание (10+)"), done: profile.bio.length >= 10 },
    { label: pick(lang, "Mutaxassislik", "Специализация"), done: profile.speciality.length >= 1 },
    { label: pick(lang, "Galereya", "Галерея"), done: profile.galleryImages.length >= 1 },
    { label: pick(lang, "Manzil", "Адрес"), done: !!profile.address },
    { label: pick(lang, "Ish vaqti", "Время"), done: profile.workDays.length > 0 && !!profile.workStart },
    { label: pick(lang, "Ijtimoiy", "Соцсети"), done: !!(profile.telegram || profile.instagram) },
  ];
}

function CompletionBar({ profile }: { profile: ProfileData }) {
  const { lang } = useTranslation();
  const checks = completionChecks(profile, lang);
  const done = checks.filter(c => c.done).length;
  const pct = Math.round((done / checks.length) * 100);
  if (pct === 100) return null;

  return (
    <div className="bg-card border border-white/6 rounded-2xl p-4 mb-4">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-semibold text-foreground">{pick(lang, "Profil to'ldirilishi", "Заполненность профиля")}</p>
        <p className="text-xs font-bold text-primary">{pct}%</p>
      </div>
      <div className="h-1.5 bg-white/8 rounded-full overflow-hidden">
        <div className="h-full bg-primary rounded-full transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
      <div className="flex flex-wrap gap-1.5 mt-3">
        {checks.map((c, i) => (
          <span key={i} className={`text-[10px] px-2 py-0.5 rounded-full border ${c.done ? "bg-emerald-500/12 border-emerald-500/20 text-emerald-400" : "bg-white/4 border-white/8 text-muted-foreground/60"}`}>
            {c.done ? "✓" : "○"} {c.label}
          </span>
        ))}
      </div>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// MAP PICKER MODAL
// ──────────────────────────────────────────────────────────────────────────────

async function reverseGeocode(lat: number, lng: number): Promise<string> {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&addressdetails=1`,
      { headers: { "Accept-Language": "uz,ru,en" } },
    );
    const data = await res.json();
    return data.display_name || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  } catch {
    return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }
}

function MapPickerModal({
  initialLat,
  initialLng,
  onSave,
  onClose,
}: {
  initialLat: number;
  initialLng: number;
  onSave: (lat: number, lng: number, address: string) => void;
  onClose: () => void;
}) {
  const { lang } = useTranslation();
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<unknown>(null);
  const markerRef = useRef<unknown>(null);
  const [address, setAddress] = useState("");
  const [geocoding, setGeocoding] = useState(false);

  useEffect(() => {
    if (!mapRef.current) return;
    let destroyed = false;

    import("leaflet").then((Lmod) => {
      const L = Lmod.default ?? Lmod;
      if (destroyed || !mapRef.current) return;

      const iconBase = "https://unpkg.com/leaflet@1.9.4/dist/images/";
      // @ts-expect-error leaflet private
      delete L.Icon.Default.prototype._getIconUrl;
      L.Icon.Default.mergeOptions({
        iconRetinaUrl: iconBase + "marker-icon-2x.png",
        iconUrl: iconBase + "marker-icon.png",
        shadowUrl: iconBase + "marker-shadow.png",
      });

      const map = (L as typeof import("leaflet")).map(mapRef.current!, {
        center: [initialLat, initialLng],
        zoom: 15,
      });
      (L as typeof import("leaflet")).tileLayer(
        "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        { attribution: "© OpenStreetMap" },
      ).addTo(map as import("leaflet").Map);

      const marker = (L as typeof import("leaflet")).marker(
        [initialLat, initialLng],
        { draggable: true },
      ).addTo(map as import("leaflet").Map);

      mapInstanceRef.current = map;
      markerRef.current = marker;

      async function handlePos(lat: number, lng: number) {
        if (destroyed) return;
        setGeocoding(true);
        const addr = await reverseGeocode(lat, lng);
        if (!destroyed) { setAddress(addr); setGeocoding(false); }
      }

      handlePos(initialLat, initialLng);

      (marker as import("leaflet").Marker).on("dragend", () => {
        const pos = (marker as import("leaflet").Marker).getLatLng();
        handlePos(pos.lat, pos.lng);
      });

      (map as import("leaflet").Map).on("click", (e: import("leaflet").LeafletMouseEvent) => {
        (marker as import("leaflet").Marker).setLatLng(e.latlng);
        handlePos(e.latlng.lat, e.latlng.lng);
      });
    });

    return () => {
      destroyed = true;
      if (mapInstanceRef.current) {
        (mapInstanceRef.current as import("leaflet").Map).remove();
        mapInstanceRef.current = null;
      }
    };
  }, []);

  function handleSave() {
    const marker = markerRef.current as import("leaflet").Marker | null;
    if (!marker) return;
    const pos = marker.getLatLng();
    onSave(pos.lat, pos.lng, address);
  }

  return (
    <div className="fixed inset-0 z-[70] flex flex-col bg-background">
      <div className="flex items-center gap-3 px-4 py-3 border-b border-white/8 shrink-0 bg-background/95 backdrop-blur-sm">
        <button
          onClick={onClose}
          className="w-9 h-9 rounded-xl bg-white/5 border border-white/8 flex items-center justify-center shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-foreground">{pick(lang, "Manzilni xaritadan tanlang", "Выберите адрес на карте")}</p>
          <p className={`text-xs truncate mt-0.5 ${geocoding ? "text-primary/60 animate-pulse" : "text-muted-foreground"}`}>
            {geocoding ? pick(lang, "Manzil aniqlanmoqda...", "Адрес определяется...") : (address || pick(lang, "Xaritaga bosing yoki pin-ni sudrang", "Нажмите на карту или перетащите метку"))}
          </p>
        </div>
        <button
          onClick={handleSave}
          disabled={geocoding}
          className="h-9 px-4 rounded-xl bg-primary text-black text-xs font-bold disabled:opacity-50 shrink-0"
        >
          {pick(lang, "Saqlash", "Сохранить")}
        </button>
      </div>
      <div ref={mapRef} className="flex-1" style={{ minHeight: 0 }} />
    </div>
  );
}

function osmPreviewUrl(lat: string, lng: string): string {
  const la = parseFloat(lat);
  const lo = parseFloat(lng);
  const d = 0.005;
  return `https://www.openstreetmap.org/export/embed.html?bbox=${lo - d},${la - d},${lo + d},${la + d}&layer=mapnik&marker=${la},${lo}`;
}

// ──────────────────────────────────────────────────────────────────────────────
// ASOSIY TAB — edit mode (no gallery/completion, those are page-level)
// ──────────────────────────────────────────────────────────────────────────────

function AsosiyTab({
  profile,
  onChange,
  onSave,
  onSpecialitySaved,
  saving,
}: {
  profile: ProfileData;
  onChange: (p: ProfileData) => void;
  onSave: () => void;
  onSpecialitySaved: (next: string[]) => void;
  saving: boolean;
}) {
  const { lang } = useTranslation();
  const imgRef = useRef<HTMLInputElement>(null);
  const emojiSlotRef = useRef<HTMLInputElement>(null);
  const tagInputRef = useRef<HTMLInputElement>(null);
  const [newTag, setNewTag] = useState("");
  const [selectedEmoji, setSelectedEmoji] = useState(DEFAULT_SPECIALTY_EMOJI);
  const tagsRef = useRef(profile.speciality);
  tagsRef.current = profile.speciality;
  const [showMapModal, setShowMapModal] = useState(false);
  const [gpsLoading, setGpsLoading] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  function set<K extends keyof ProfileData>(k: K, v: ProfileData[K]) {
    onChange({ ...profile, [k]: v });
  }

  function handleGPS() {
    if (!navigator.geolocation) {
      setGpsError(pick(lang, "Brauzer joylashuvni qo'llab-quvvatlamaydi", "Браузер не поддерживает геолокацию"));
      return;
    }
    setGpsLoading(true);
    setGpsError(null);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const addr = await reverseGeocode(lat, lng);
        onChange({ ...profile, latitude: String(lat), longitude: String(lng), address: addr });
        setGpsLoading(false);
      },
      (err) => {
        setGpsLoading(false);
        if (err.code === 1) setGpsError(pick(lang, "Joylashuvga ruxsat berilmadi", "Доступ к геолокации запрещён"));
        else setGpsError(pick(lang, "Joylashuvni aniqlab bo'lmadi", "Не удалось определить местоположение"));
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }

  function handleAvatarChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => set("avatarUrl", ev.target?.result as string);
    reader.readAsDataURL(file);
  }

  function toggleDay(key: string) {
    const next = profile.workDays.includes(key)
      ? profile.workDays.filter(d => d !== key)
      : [...profile.workDays, key];
    set("workDays", next);
  }

  async function persistTags(next: string[]) {
    tagsRef.current = next;
    onChange({ ...profile, speciality: next });
    try {
      await apiPut("/api/settings/profile", { specializations: JSON.stringify(next) });
      onSpecialitySaved(next);
    } catch {
      /* local list still updates; full Saqlash will retry */
    }
  }

  function pickQuickEmoji(emoji: string) {
    setSelectedEmoji(emoji);
    setNewTag(stripLeadingEmoji(newTag));
    tagInputRef.current?.focus();
  }

  function pickCustomEmoji() {
    setSelectedEmoji("");
    window.setTimeout(() => {
      const el = emojiSlotRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(0, el.value.length);
    }, 0);
  }

  function onEmojiSlot(value: string) {
    if (!value) {
      setSelectedEmoji("");
      return;
    }
    const emoji = leadingEmoji(value);
    if (emoji) {
      setSelectedEmoji(emoji);
      const rest = stripLeadingEmoji(value);
      if (rest) setNewTag((prev) => prev || rest);
      window.setTimeout(() => tagInputRef.current?.focus(), 0);
      return;
    }
    setSelectedEmoji(selectedEmoji || DEFAULT_SPECIALTY_EMOJI);
    setNewTag((prev) => prev || value.trim());
    window.setTimeout(() => tagInputRef.current?.focus(), 0);
  }

  function onTagInput(value: string) {
    if (startsWithEmoji(value)) {
      const emoji = leadingEmoji(value);
      if (emoji) setSelectedEmoji(emoji);
      setNewTag(stripLeadingEmoji(value));
      return;
    }
    setNewTag(value);
  }

  function addTag() {
    const tag = formatSpecialtyTag(newTag, selectedEmoji || DEFAULT_SPECIALTY_EMOJI);
    const name = stripLeadingEmoji(tag);
    const current = tagsRef.current;
    if (!name || current.length >= MAX_SPECIALTY_TAGS) return;
    const exists = current.some(
      (s) => stripLeadingEmoji(s).toLowerCase() === name.toLowerCase(),
    );
    if (exists) {
      setNewTag("");
      setSelectedEmoji(DEFAULT_SPECIALTY_EMOJI);
      return;
    }
    void persistTags([...current, tag]);
    setNewTag("");
    setSelectedEmoji(DEFAULT_SPECIALTY_EMOJI);
    tagInputRef.current?.blur();
  }

  function submitTag(e?: { preventDefault?: () => void }) {
    e?.preventDefault?.();
    addTag();
  }

  function removeTag(i: number) {
    void persistTags(tagsRef.current.filter((_, idx) => idx !== i));
  }

  const warn = (label: string) => (
    <p className="text-[11px] text-amber-500/80 flex items-center gap-1 mt-1">
      <span>⚠️</span> {label}
    </p>
  );

  return (
    <div className="space-y-6 pb-28">
      {/* Avatar */}
      <div className="space-y-2">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Avatar (profil rasmi)", "Фото профиля")}</label>
        <div className="flex items-center gap-4">
          <div
            className="w-16 h-16 rounded-2xl border border-white/12 bg-white/5 overflow-hidden cursor-pointer shrink-0 relative hover:border-white/25 transition-colors"
            onClick={() => imgRef.current?.click()}
          >
            {profile.avatarUrl
              ? <img src={profile.avatarUrl} className="w-full h-full object-cover" alt="" />
              : <div className="w-full h-full flex items-center justify-center text-muted-foreground/40"><Camera className="w-5 h-5" /></div>
            }
            <div className="absolute bottom-0.5 right-0.5 w-5 h-5 rounded-full bg-primary flex items-center justify-center">
              <Camera className="w-2.5 h-2.5 text-black" />
            </div>
          </div>
          <div>
            <button onClick={() => imgRef.current?.click()} className="text-xs text-primary font-semibold hover:text-primary/80 transition-colors">
              {pick(lang, "Rasm yuklash", "Загрузить фото")}
            </button>
            <p className="text-xs text-muted-foreground/50 mt-0.5">{pick(lang, "Kvadrat rasm tavsiya etiladi", "Лучше квадратное фото")}</p>
            {profile.avatarUrl && (
              <button onClick={() => set("avatarUrl", "")} className="text-xs text-destructive/70 hover:text-destructive transition-colors mt-0.5 block">
                {pick(lang, "O'chirish", "Удалить")}
              </button>
            )}
          </div>
        </div>
        <input ref={imgRef} type="file" accept="image/*" className="hidden" onChange={handleAvatarChange} />
      </div>

      {/* Name */}
      <div className="space-y-1.5">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Ism / Nom", "Имя")}</label>
        <input
          value={profile.pageName}
          onChange={e => set("pageName", e.target.value)}
          placeholder={pick(lang, "Sardor Barber", "Имя барбера")}
          className="w-full h-11 px-4 rounded-2xl bg-white/5 border border-white/8 text-sm text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:border-primary/50 transition-colors"
        />
      </div>

      {/* Brand name */}
      <div className="space-y-1.5">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Brend nomi (ixtiyoriy)", "Название бренда (необязательно)")}</label>
        <input
          value={profile.brandName}
          onChange={e => set("brandName", e.target.value)}
          placeholder={pick(lang, "Sardor Barbershop", "Название барбершопа")}
          className="w-full h-11 px-4 rounded-2xl bg-white/5 border border-white/8 text-sm text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:border-primary/50 transition-colors"
        />
      </div>

      {/* Bio */}
      <div className="space-y-1.5">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Tavsif (Bio)", "Описание")}</label>
        <textarea
          value={profile.bio}
          onChange={e => set("bio", e.target.value)}
          rows={3}
          maxLength={200}
          placeholder={pick(lang, "O'zingiz yoki saloningiz haqida qisqa tavsif...", "Коротко о себе или салоне...")}
          className="w-full px-4 py-3 rounded-2xl bg-white/5 border border-white/8 text-sm text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:border-primary/50 transition-colors resize-none"
        />
        <p className="text-xs text-muted-foreground/40 text-right">{profile.bio.length} / 200</p>
        {profile.bio.length < 10 && warn(pick(lang, "Kamida 10 ta belgi kiriting", "Введите минимум 10 символов"))}
      </div>

      {/* Speciality tags */}
      <div className="space-y-2">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Mutaxassislik teglari", "Теги специализации")}</label>
        <SpecialtyTagScroller>
          {profile.speciality.map((s, i) => (
            <span key={`${s}-${i}`} className={SPECIALTY_PILL_CLASS}>
              {specialtyDisplayIcon(s) && <span aria-hidden="true">{specialtyDisplayIcon(s)}</span>}
              {s}
              <button
                type="button"
                onClick={() => removeTag(i)}
                className="ml-0.5 hover:text-destructive transition-colors"
                aria-label="Tegni o'chirish"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </SpecialtyTagScroller>
        <div className="flex gap-1.5 overflow-x-auto scrollbar-none pb-0.5">
          {SPECIALTY_QUICK_EMOJIS.map((emoji) => {
            const active = selectedEmoji === emoji;
            return (
              <button
                key={emoji}
                type="button"
                onClick={() => pickQuickEmoji(emoji)}
                className={`h-9 min-w-9 shrink-0 rounded-full border text-base transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/15"
                    : "border-white/8 bg-white/5 hover:border-white/20"
                }`}
                aria-pressed={active}
                aria-label={`Emoji ${emoji}`}
              >
                {emoji}
              </button>
            );
          })}
          <button
            type="button"
            onClick={pickCustomEmoji}
            className={`h-9 min-w-9 shrink-0 rounded-full border text-lg font-medium leading-none transition-colors ${
              !selectedEmoji
                ? "border-zinc-600 bg-zinc-800 text-zinc-300"
                : "border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:border-zinc-700 hover:text-zinc-300"
            }`}
            aria-label="O'zingizning emojingizni tanlang"
          >
            +
          </button>
        </div>
        <form className="flex gap-2" onSubmit={submitTag}>
          <div className="flex-1 h-10 flex items-center rounded-xl bg-white/5 border border-white/8 focus-within:border-primary/50">
            <input
              ref={emojiSlotRef}
              value={selectedEmoji}
              onChange={e => onEmojiSlot(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (stripLeadingEmoji(newTag)) addTag();
                  else tagInputRef.current?.focus();
                }
              }}
              aria-label="Teg emojisi"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              className="w-9 min-w-9 h-full bg-transparent border-0 pl-2 text-base text-center caret-primary focus:outline-none"
            />
            <input
              ref={tagInputRef}
              value={newTag}
              onChange={e => onTagInput(e.target.value)}
              placeholder={pick(lang, "Mutaxassisligingizni yozing...", "Напишите специализацию...")}
              enterKeyHint="done"
              className="flex-1 min-w-0 h-full bg-transparent border-0 pr-3 text-sm placeholder:text-muted-foreground/50 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={!newTag.trim() || profile.speciality.length >= MAX_SPECIALTY_TAGS}
            aria-label="Teg qo'shish"
            className={`h-10 w-10 shrink-0 rounded-xl flex items-center justify-center transition-colors ${
              newTag.trim() && profile.speciality.length < MAX_SPECIALTY_TAGS
                ? "bg-amber-400 text-black border border-amber-300 shadow-sm shadow-amber-400/30"
                : "bg-zinc-900 text-zinc-600 border border-zinc-800"
            }`}
          >
            <Plus className="w-5 h-5" />
          </button>
        </form>
        <p className="text-[11px] text-muted-foreground/55 leading-snug">
          {pick(lang, "💡 Klaviaturangizdagi emojilardan ham foydalanishingiz mumkin", "💡 Можно использовать эмодзи с клавиатуры")}
        </p>
      </div>

      {/* Phone — read-only + visibility toggle */}
      <div className="space-y-2">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Telefon raqam", "Номер телефона")}</label>
        <div className="flex items-center gap-3 bg-white/3 border border-white/6 rounded-2xl px-4 py-3">
          <Phone className="w-4 h-4 text-primary/60 shrink-0" />
          <input
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={profile.phone}
            onChange={(e) => set("phone", e.target.value)}
            placeholder="+998 90 123 45 67"
            className="flex-1 min-w-0 bg-transparent text-sm font-medium text-foreground placeholder:text-muted-foreground/50 focus:outline-none"
          />
        </div>
        <div className="flex items-center justify-between px-1">
          <span className="text-xs text-muted-foreground">{pick(lang, "Mijozlarga ko'rsatish", "Показывать клиентам")}</span>
          <button
            onClick={() => set("phoneVisible", !profile.phoneVisible)}
            className={`relative w-10 h-5.5 rounded-full transition-all ${profile.phoneVisible ? "bg-primary" : "bg-white/10"}`}
            style={{ height: 22, width: 40 }}
          >
            <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${profile.phoneVisible ? "translate-x-[18px]" : "translate-x-0"}`} />
          </button>
        </div>
      </div>

      {/* Address / Map */}
      <div className="space-y-2">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Manzil", "Адрес")}</label>

        {profile.latitude && profile.longitude ? (
          <div className="relative rounded-2xl overflow-hidden border border-white/10" style={{ height: 160 }}>
            <iframe
              src={osmPreviewUrl(profile.latitude, profile.longitude)}
              className="w-full h-full"
              style={{ border: 0, pointerEvents: "none" }}
              scrolling="no"
              loading="lazy"
              title="Joylashuv"
            />
            <div className="absolute bottom-2 right-2 flex gap-1.5">
              <button
                onClick={handleGPS}
                disabled={gpsLoading}
                title="Joriy joylashuvni aniqlash"
                className="h-8 px-3 rounded-xl bg-black/70 backdrop-blur-sm text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-60"
              >
                {gpsLoading
                  ? <span className="w-3 h-3 border border-white/50 border-t-white rounded-full animate-spin" />
                  : <Navigation className="w-3 h-3" />
                }
              </button>
              <button
                onClick={() => setShowMapModal(true)}
                className="h-8 px-3 rounded-xl bg-black/70 backdrop-blur-sm text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <MapPin className="w-3 h-3" /> {pick(lang, "O'zgartirish", "Изменить")}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              onClick={() => setShowMapModal(true)}
              className="flex-1 h-24 rounded-2xl border border-dashed border-white/15 flex flex-col items-center justify-center gap-1.5 text-muted-foreground hover:border-primary/30 hover:text-primary/80 transition-all"
            >
              <MapPin className="w-4 h-4" />
              <span className="text-xs">{pick(lang, "Xaritadan tanlash", "Выбрать на карте")}</span>
            </button>
            <button
              onClick={handleGPS}
              disabled={gpsLoading}
              className="flex-1 h-24 rounded-2xl border border-dashed border-emerald-500/25 flex flex-col items-center justify-center gap-1.5 text-emerald-400/70 hover:border-emerald-500/50 hover:text-emerald-400 transition-all disabled:opacity-50"
            >
              {gpsLoading
                ? <span className="w-4 h-4 border border-emerald-400/50 border-t-emerald-400 rounded-full animate-spin" />
                : <Navigation className="w-4 h-4" />
              }
              <span className="text-xs">{gpsLoading ? pick(lang, "Aniqlanmoqda...", "Определяется...") : pick(lang, "Joylashuvimni aniqlash", "Определить моё местоположение")}</span>
            </button>
          </div>
        )}
        {gpsError && (
          <p className="text-xs text-destructive/80 px-1">{gpsError}</p>
        )}

        <input
          value={profile.address}
          onChange={e => set("address", e.target.value)}
          placeholder={pick(lang, "Manzilni qo'lda yozish", "Написать адрес вручную")}
          className="w-full h-10 px-3 rounded-xl bg-white/5 border border-white/8 text-xs text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:border-primary/50 transition-colors"
        />

        <div className="flex gap-2">
          <input
            value={profile.mapLink}
            onChange={e => set("mapLink", e.target.value)}
            placeholder={pick(lang, "Google Maps / Yandex Maps havolasi", "Ссылка Google Maps / Yandex Maps")}
            className="flex-1 h-10 px-3 rounded-xl bg-white/5 border border-white/8 text-xs text-muted-foreground focus:outline-none focus:border-primary/50 transition-colors"
          />
          {safeUrl(profile.mapLink) && (
            <a
              href={safeUrl(profile.mapLink)!}
              target="_blank"
              rel="noopener noreferrer"
              className="h-10 px-3 rounded-xl bg-primary/10 border border-primary/20 text-primary flex items-center text-xs font-semibold gap-1.5 hover:bg-primary/20 transition-colors shrink-0"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
      </div>

      {showMapModal && (
        <MapPickerModal
          initialLat={profile.latitude ? parseFloat(profile.latitude) : 41.2995}
          initialLng={profile.longitude ? parseFloat(profile.longitude) : 69.2401}
          onSave={(lat, lng, address) => {
            onChange({
              ...profile,
              latitude: String(lat),
              longitude: String(lng),
              address: address,
            });
            setShowMapModal(false);
          }}
          onClose={() => setShowMapModal(false)}
        />
      )}

      {/* Work schedule */}
      <div className="space-y-3">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Ish vaqti", "Рабочее время")}</label>

        {/* 7-day checkboxes */}
        <div>
          <p className="text-xs text-muted-foreground mb-2">{pick(lang, "Ish kunlari", "Рабочие дни")}</p>
          <div className="flex gap-2 flex-wrap">
            {DAYS.map((d, i) => {
              const active = profile.workDays.includes(d.key);
              return (
                <button
                  key={d.key}
                  onClick={() => toggleDay(d.key)}
                  className={`w-10 h-10 rounded-xl text-xs font-bold border transition-all ${active ? "bg-primary/20 border-primary/40 text-primary" : "bg-white/5 border-white/8 text-muted-foreground hover:border-white/20 hover:text-foreground"}`}
                >
                  {weekdayNames(lang)[i]}
                </button>
              );
            })}
          </div>
          {profile.workDays.length === 0 && warn(pick(lang, "Hech bo'lmaganda bitta kun tanlang", "Выберите хотя бы один день"))}
        </div>

        {/* Hours */}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">{pick(lang, "Ish boshlanishi", "Начало работы")}</p>
            <input value={profile.workStart} onChange={e => set("workStart", e.target.value)} placeholder="09:00"
              className="w-full h-10 px-3 rounded-xl bg-white/5 border border-white/8 text-sm text-center focus:outline-none focus:border-primary/50" />
          </div>
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">{pick(lang, "Ish tugashi", "Конец работы")}</p>
            <input value={profile.workEnd} onChange={e => set("workEnd", e.target.value)} placeholder="20:00"
              className="w-full h-10 px-3 rounded-xl bg-white/5 border border-white/8 text-sm text-center focus:outline-none focus:border-primary/50" />
          </div>
        </div>

        {/* Lunch */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-xs text-muted-foreground">{pick(lang, "Tushlik vaqtini qo'shish", "Добавить обед")}</p>
            <button
              onClick={() => set("lunchEnabled", !profile.lunchEnabled)}
              className={`relative rounded-full transition-all shrink-0`}
              style={{ height: 22, width: 40 }}
            >
              <span className={`absolute inset-0 rounded-full transition-colors ${profile.lunchEnabled ? "bg-primary" : "bg-white/10"}`} />
              <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${profile.lunchEnabled ? "translate-x-[18px]" : "translate-x-0"}`} />
            </button>
          </div>
          {profile.lunchEnabled && (
            <div className="flex items-center gap-2">
              <input value={profile.lunchStart} onChange={e => set("lunchStart", e.target.value)} placeholder="13:00"
                className="w-28 h-10 px-3 rounded-xl bg-white/5 border border-white/8 text-sm text-center focus:outline-none focus:border-primary/50" />
              <span className="text-muted-foreground text-xs">—</span>
              <input value={profile.lunchEnd} onChange={e => set("lunchEnd", e.target.value)} placeholder="14:00"
                className="w-28 h-10 px-3 rounded-xl bg-white/5 border border-white/8 text-sm text-center focus:outline-none focus:border-primary/50" />
            </div>
          )}
        </div>

        {/* Buffer time (same value as settings/profile) */}
        <BufferTimeField showInfo value={profile.bufferTime} onChange={v => set("bufferTime", v)} />
      </div>

      {/* Social */}
      <div className="space-y-3">
        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{pick(lang, "Ijtimoiy tarmoqlar", "Соцсети")}</label>

        {/* Telegram — read-only, clickable if username set */}
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 rounded-xl bg-[#2AABEE]/10 border border-[#2AABEE]/20 flex items-center justify-center shrink-0">
            <Send className="w-4 h-4 text-[#2AABEE]" />
          </div>
          {profile.telegram ? (
            <div className="flex-1 h-10 rounded-xl bg-white/5 border border-white/8 flex items-center overflow-hidden">
              <span className="pl-3 pr-1 text-sm text-muted-foreground/60 select-none shrink-0">@</span>
              <a
                href={`https://t.me/${profile.telegram.replace(/^@+/, "")}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 h-full flex items-center text-sm text-[#2AABEE] hover:underline pr-3"
              >
                {profile.telegram.replace(/^@+/, "")}
              </a>
            </div>
          ) : (
            <div className="flex-1 h-10 px-3 rounded-xl bg-white/5 border border-white/4 flex items-center text-sm text-muted-foreground/50 cursor-default">
              {pick(lang, "Telegram orqali kirish orqali qo'shiladi", "Добавится при входе через Telegram")}
            </div>
          )}
        </div>

        {/* Instagram — username only, @ auto-prepended */}
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-pink-500/20 to-violet-500/20 border border-pink-500/20 flex items-center justify-center shrink-0">
            <Instagram className="w-4 h-4 text-pink-400" />
          </div>
          <div className="flex-1 h-10 rounded-xl bg-white/5 border border-white/8 flex items-center overflow-hidden focus-within:border-primary/50 transition-colors">
            <span className="pl-3 pr-1 text-sm text-muted-foreground/60 select-none shrink-0">@</span>
            <input
              value={profile.instagram.replace(/^@+/, "")}
              onChange={e => set("instagram", e.target.value.replace(/^@+/, ""))}
              placeholder="username"
              className="flex-1 h-full bg-transparent text-sm focus:outline-none pr-3"
            />
          </div>
        </div>
      </div>

      {/* Save button */}
      <button
        onClick={onSave}
        disabled={saving || !profile.name.trim()}
        className="w-full h-12 rounded-2xl bg-primary text-black font-bold text-sm flex items-center justify-center gap-2 shadow-xl shadow-primary/20 disabled:opacity-50 disabled:cursor-not-allowed transition-all hover:bg-primary/90"
      >
        {saving
          ? <><span className="w-4 h-4 border-2 border-black/30 border-t-black rounded-full animate-spin" /> {pick(lang, "Saqlanmoqda...", "Сохраняется...")}</>
          : <><Save className="w-4 h-4" /> {pick(lang, "Saqlash", "Сохранить")}</>
        }
      </button>
    </div>
  );
}

// ServiceForm is imported from @/components/ServiceForm

function useViewportFrame() {
  const [frame, setFrame] = useState({ inset: 0, visible: 800 });

  useEffect(() => {
    function read() {
      const vv = window.visualViewport;
      if (!vv) {
        setFrame({ inset: 0, visible: window.innerHeight });
        return;
      }
      setFrame({
        inset: Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)),
        visible: Math.round(vv.height),
      });
    }
    read();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", read);
    vv?.addEventListener("scroll", read);
    window.addEventListener("resize", read);
    return () => {
      vv?.removeEventListener("resize", read);
      vv?.removeEventListener("scroll", read);
      window.removeEventListener("resize", read);
    };
  }, []);

  return frame;
}

function ServiceSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const { inset, visible } = useViewportFrame();
  const keyboardOpen = inset > 80;
  const height = keyboardOpen ? Math.max(280, visible - 12) : Math.round(visible * 0.75);

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center">
      <motion.button
        type="button"
        aria-label="Yopish"
        data-testid="service-sheet-backdrop"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />
      <motion.div
        data-testid="service-sheet"
        initial={{ y: "100%" }}
        animate={{ y: 0 }}
        exit={{ y: "100%" }}
        transition={{ type: "spring", damping: 30, stiffness: 280 }}
        className="relative w-full max-w-md bg-card rounded-t-3xl border-t border-white/8 flex flex-col shadow-2xl"
        style={{ height, marginBottom: inset }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mt-3 shrink-0" />
        <div className="flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-8">
          {children}
        </div>
      </motion.div>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// XIZMATLAR TAB — real API CRUD
// ──────────────────────────────────────────────────────────────────────────────

function XizmatlarTab({
  services,
  onReload,
}: {
  services: ServiceItem[];
  onReload: () => void;
}) {
  const { lang } = useTranslation();
  const [activeCat, setActiveCat] = useState<string | null>(null);
  const [addingOrEditing, setAddingOrEditing] = useState<"new" | string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [renameCat, setRenameCat] = useState<ServiceCategory | null>(null);
  const [renameVal, setRenameVal] = useState("");
  const [renameLoading, setRenameLoading] = useState(false);
  const [deleteCat, setDeleteCat] = useState<ServiceCategory | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);

  const { data: categories = [], isLoading: catsLoading } = useListCategories();
  const createCatMut = useCreateCategory();
  const updateCatMut = useUpdateCategory();
  const deleteCatMut = useDeleteCategory();
  const seedMut = useSeedCategories();

  const [showNewCat, setShowNewCat] = useState(false);
  const [newCatName, setNewCatName] = useState("");
  const [catCreating, setCatCreating] = useState(false);
  const catScrollRef = useRef<HTMLDivElement>(null);
  const newCatRowRef = useRef<HTMLDivElement>(null);
  const newCatInputRef = useRef<HTMLInputElement>(null);
  const catEdgeRef = useRef({ left: false, right: false });
  const [catEdge, setCatEdge] = useState({ left: false, right: false });

  const updateCatFade = useCallback(() => {
    const el = catScrollRef.current;
    const next = !el
      ? { left: false, right: false }
      : {
          left: el.scrollLeft > 8,
          right: el.scrollWidth - el.clientWidth - el.scrollLeft > 8,
        };
    const prev = catEdgeRef.current;
    if (prev.left === next.left && prev.right === next.right) return;
    catEdgeRef.current = next;
    setCatEdge(next);
  }, []);

  useEffect(() => {
    updateCatFade();
    const el = catScrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => updateCatFade());
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => ro.disconnect();
  }, [updateCatFade, categories.length, showNewCat, catsLoading]);

  useEffect(() => {
    if (!showNewCat) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        const scroller = catScrollRef.current;
        const row = newCatRowRef.current;
        if (scroller && row) {
          const scrollerRect = scroller.getBoundingClientRect();
          const rowRect = row.getBoundingClientRect();
          const extraRight = rowRect.right - scrollerRect.right;
          const extraLeft = scrollerRect.left - rowRect.left;
          if (extraRight > 1) scroller.scrollBy({ left: extraRight + 12, behavior: "smooth" });
          else if (extraLeft > 1) scroller.scrollBy({ left: -(extraLeft + 12), behavior: "smooth" });
        }
        newCatInputRef.current?.focus({ preventScroll: true });
        updateCatFade();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    };
  }, [showNewCat, updateCatFade]);

  // Auto-seed default categories on first load when list is empty
  useEffect(() => {
    if (!catsLoading && categories.length === 0 && !seedMut.isPending) {
      seedMut.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catsLoading]);

  async function handleCreateCat() {
    const trimmed = newCatName.trim();
    if (!trimmed) return;
    setCatCreating(true);
    try {
      await createCatMut.mutateAsync(trimmed);
      setShowNewCat(false);
      setNewCatName("");
    } finally {
      setCatCreating(false);
    }
  }

  const filtered = activeCat === null
    ? services
    : services.filter(s => s.categoryId === activeCat);

  async function handleSave(item: ServiceFormData) {
    setSaving(true); setError("");
    try {
      const body = { name: item.name, categoryId: item.categoryId || null, duration: item.duration, price: item.price };
      if (item.id) { await apiPut(`/api/services/${item.id}`, body); }
      else { await apiPost("/api/services", body); }
      setAddingOrEditing(null);
      onReload();
    } catch { setError(pick(lang, "Xatolik yuz berdi. Qayta urinib ko'ring.", "Не получилось. Попробуйте ещё раз.")); }
    finally { setSaving(false); }
  }

  async function handleDelete(id: string) {
    try { await apiDelete(`/api/services/${id}`); onReload(); }
    catch { setError(pick(lang, "O'chirishda xatolik yuz berdi.", "Не удалось удалить.")); }
  }

  async function handleRename() {
    if (!renameCat || !renameVal.trim()) return;
    setRenameLoading(true);
    try { await updateCatMut.mutateAsync({ id: renameCat.id, name: renameVal.trim() }); setRenameCat(null); }
    finally { setRenameLoading(false); }
  }

  async function handleDeleteCat() {
    if (!deleteCat) return;
    setDeleteLoading(true);
    try {
      await deleteCatMut.mutateAsync(deleteCat.id);
      if (activeCat === deleteCat.id) setActiveCat(null);
      setDeleteCat(null);
      onReload();
    } finally { setDeleteLoading(false); }
  }

  const editing = addingOrEditing !== null && addingOrEditing !== "new"
    ? services.find(s => s.id === addingOrEditing)
    : undefined;
  const formInitial: Partial<ServiceFormData> | undefined = addingOrEditing === null
    ? undefined
    : editing
      ? { id: editing.id, name: editing.name, categoryId: editing.categoryId, duration: editing.duration, price: editing.price, description: editing.description }
      : { categoryId: activeCat };

  return (
    <div className="pb-10">
      {error && <p className="text-xs text-destructive bg-destructive/10 rounded-xl px-3 py-2 mb-3">{error}</p>}

      {/* Category filter row */}
      {!catsLoading && (
        <div className="relative mb-4">
          <div
            ref={catScrollRef}
            data-testid="category-scroll"
            onScroll={updateCatFade}
            className="flex gap-1.5 overflow-x-auto pb-3 scrollbar-hide"
          >
            <button onClick={() => setActiveCat(null)}
              className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-semibold border transition-all ${activeCat === null ? "bg-primary/15 border-primary/30 text-primary" : "bg-white/4 border-white/8 text-muted-foreground"}`}>
              {pick(lang, "Hammasi", "Все")}
            </button>
            {categories.map((c: ServiceCategory) => (
              <div key={c.id} className="shrink-0 flex items-center gap-0.5">
                <button onClick={() => setActiveCat(c.id === activeCat ? null : c.id)}
                  className={`px-3 py-1.5 rounded-l-full text-xs font-semibold border border-r-0 transition-all ${activeCat === c.id ? "bg-primary/15 border-primary/30 text-primary" : "bg-white/4 border-white/8 text-muted-foreground"}`}>
                  {categoryLabel(lang, c.name)}
                </button>
                <div className={`flex items-center border transition-all rounded-r-full overflow-hidden ${activeCat === c.id ? "border-primary/30 bg-primary/15" : "border-white/8 bg-white/4"}`}>
                  <button onClick={() => { setRenameCat(c); setRenameVal(c.name); }}
                    className="w-6 h-7 flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors">
                    <Pencil className="w-2.5 h-2.5" />
                  </button>
                  <button onClick={() => setDeleteCat(c)}
                    className="w-6 h-7 flex items-center justify-center text-muted-foreground hover:text-destructive transition-colors">
                    <Trash2 className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>
            ))}

            {/* Add category inline */}
            {showNewCat ? (
              <div ref={newCatRowRef} data-testid="new-category-row" className="flex items-center gap-1 shrink-0">
                <input
                  ref={newCatInputRef}
                  data-testid="new-category-input"
                  value={newCatName}
                  onChange={e => setNewCatName(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && handleCreateCat()}
                  placeholder={pick(lang, "Kategoriya nomi", "Название категории")}
                  className="h-8 px-2 w-28 rounded-full text-xs bg-white/5 border border-white/15 focus:outline-none focus:border-primary/50"
                />
                <button data-testid="new-category-save" onClick={handleCreateCat} disabled={catCreating || !newCatName.trim()}
                  className="h-8 w-8 rounded-full bg-primary/15 border border-primary/30 text-primary flex items-center justify-center shrink-0 disabled:opacity-40">
                  {catCreating
                    ? <span className="w-3 h-3 border border-primary/40 border-t-primary rounded-full animate-spin" />
                    : <Check className="w-3.5 h-3.5" />}
                </button>
                <button data-testid="new-category-cancel" onClick={() => { setShowNewCat(false); setNewCatName(""); }}
                  className="h-8 w-8 rounded-full bg-white/5 border border-white/10 text-muted-foreground flex items-center justify-center shrink-0">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button data-testid="add-category" onClick={() => setShowNewCat(true)}
                className="shrink-0 px-3 py-1.5 rounded-full text-xs font-semibold border border-dashed border-white/15 text-muted-foreground hover:text-foreground hover:border-white/30 transition-all flex items-center gap-1">
                <Plus className="w-3 h-3" /> {pick(lang, "Yangi", "Новая")}
              </button>
            )}
          </div>
          {catEdge.left && (
            <div data-testid="category-fade-left" className="pointer-events-none absolute inset-y-0 left-0 w-8 bg-gradient-to-r from-background to-transparent" />
          )}
          {catEdge.right && (
            <div data-testid="category-fade-right" className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-background to-transparent" />
          )}
        </div>
      )}

      <div className="space-y-2.5 mb-4">
        <AnimatePresence>
          {filtered.map((s, i) => (
            <motion.div key={s.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: -16 }} transition={{ delay: i * 0.03 }}>
              <div className="bg-card border border-white/6 rounded-2xl p-4 flex items-center gap-3 hover:border-white/10 transition-colors">
                <div className="w-11 h-11 rounded-xl bg-white/5 border border-white/8 flex items-center justify-center text-xl shrink-0">{serviceIcon({ ...s, category: categories.find((c: ServiceCategory) => c.id === s.categoryId)?.name || s.category })}</div>
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-sm text-foreground truncate">{s.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {s.categoryId && categories.find((c: ServiceCategory) => c.id === s.categoryId)?.name
                      ? <span className="text-primary/70 mr-1">{categoryLabel(lang, categories.find((c: ServiceCategory) => c.id === s.categoryId)?.name || "")} ·</span>
                      : null}
                    {serviceTime(s.duration, lang)} · <span className="text-foreground/70">{formatPriceShort(s.price)} {pick(lang, "so'm", "сум")}</span>
                  </p>
                </div>
                <div className="flex gap-1.5 shrink-0">
                  <button onClick={() => setAddingOrEditing(s.id)} className="w-9 h-9 rounded-xl bg-white/5 flex items-center justify-center hover:bg-white/10 transition-colors text-muted-foreground hover:text-foreground"><Pencil className="w-3.5 h-3.5" /></button>
                  <button onClick={() => handleDelete(s.id)} className="w-9 h-9 rounded-xl bg-white/5 flex items-center justify-center hover:bg-destructive/10 transition-colors text-muted-foreground hover:text-destructive"><Trash2 className="w-3.5 h-3.5" /></button>
                </div>
              </div>
            </motion.div>
          ))}
        </AnimatePresence>

        {filtered.length === 0 && (
          <div className="text-center py-12 border border-dashed border-white/8 rounded-2xl">
            <Tag className="w-8 h-8 text-muted-foreground/20 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">{pick(lang, "Bu kategoriyada xizmat yo'q", "В этой категории нет услуг")}</p>
          </div>
        )}
      </div>

      <button onClick={() => setAddingOrEditing("new")}
        className="w-full h-12 rounded-2xl border border-dashed border-white/15 text-muted-foreground hover:text-foreground hover:border-white/25 hover:bg-white/3 transition-all flex items-center justify-center gap-2 text-sm font-semibold">
        <Plus className="w-4 h-4" /> {pick(lang, "Xizmat qo'shish", "Добавить услугу")}
      </button>

      {/* Rename category modal */}
      <AnimatePresence>
        {renameCat && (
          <div className="fixed inset-0 z-50 flex items-end justify-center">
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setRenameCat(null)} />
            <motion.div initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }} transition={{ type: "spring", damping: 30, stiffness: 280 }}
              className="relative w-full max-w-md bg-card rounded-t-3xl z-10 border-t border-white/8 px-5 py-6" onClick={e => e.stopPropagation()}>
              <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mb-5" />
              <h3 className="text-base font-bold text-foreground mb-4">{pick(lang, "Kategoriyani nomlash", "Название категории")}</h3>
              <input autoFocus value={renameVal} onChange={e => setRenameVal(e.target.value)} onKeyDown={e => e.key === "Enter" && handleRename()}
                className="w-full h-11 px-4 rounded-2xl bg-white/5 border border-white/8 text-sm focus:outline-none focus:border-primary/50 mb-4" />
              <div className="flex gap-3">
                <button onClick={() => setRenameCat(null)} className="flex-1 h-11 rounded-2xl bg-white/5 border border-white/8 text-sm font-semibold text-muted-foreground">{pick(lang, "Bekor", "Отмена")}</button>
                <button onClick={handleRename} disabled={!renameVal.trim() || renameLoading}
                  className="flex-1 h-11 rounded-2xl bg-primary text-black text-sm font-bold disabled:opacity-40 flex items-center justify-center">
                  {renameLoading ? <span className="w-4 h-4 border-2 border-black/30 border-t-black rounded-full animate-spin" /> : pick(lang, "Saqlash", "Сохранить")}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {addingOrEditing !== null && (
          <ServiceSheet onClose={() => { if (!saving) setAddingOrEditing(null); }}>
            {error && <p className="text-xs text-destructive bg-destructive/10 rounded-xl px-3 py-2 mb-3">{error}</p>}
            <ServiceForm
              key={addingOrEditing}
              initial={formInitial}
              onSave={handleSave}
              onCancel={() => { if (!saving) setAddingOrEditing(null); }}
              saving={saving}
            />
          </ServiceSheet>
        )}
      </AnimatePresence>

      {/* Delete category confirm modal */}
      <AnimatePresence>
        {deleteCat && (
          <div className="fixed inset-0 z-50 flex items-end justify-center">
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setDeleteCat(null)} />
            <motion.div initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }} transition={{ type: "spring", damping: 30, stiffness: 280 }}
              className="relative w-full max-w-md bg-card rounded-t-3xl z-10 border-t border-white/8 px-5 py-6" onClick={e => e.stopPropagation()}>
              <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mb-5" />
              <div className="flex flex-col items-center text-center gap-3 mb-6">
                <div className="w-14 h-14 rounded-2xl bg-destructive/15 border border-destructive/25 flex items-center justify-center text-3xl">🗑️</div>
                <h3 className="text-base font-bold text-foreground">{pick(lang, `"${deleteCat.name}" o'chirilsinmi?`, `Удалить «${categoryLabel(lang, deleteCat.name)}»?`)}</h3>
                <p className="text-sm text-muted-foreground leading-relaxed">{pick(lang, "Bu kategoriya o'chiriladi. Unga bog'liq xizmatlar kategoriyasiz qoladi (o'chirilmaydi).", "Категория будет удалена. Услуги в ней останутся, но без категории.")}</p>
              </div>
              <div className="flex gap-3">
                <button onClick={() => setDeleteCat(null)} className="flex-1 h-11 rounded-2xl bg-white/5 border border-white/8 text-sm font-semibold text-muted-foreground">{pick(lang, "Bekor", "Отмена")}</button>
                <button onClick={handleDeleteCat} disabled={deleteLoading}
                  className="flex-1 h-11 rounded-2xl bg-destructive text-white text-sm font-bold disabled:opacity-40 flex items-center justify-center">
                  {deleteLoading ? <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : pick(lang, "O'chirish", "Удалить")}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// BOOKING MODAL (unchanged logic, demo slots)
// ──────────────────────────────────────────────────────────────────────────────

type BookingStep = "time" | "info" | "verifying" | "done";
type DateOpt = "today" | "tomorrow" | "custom";
interface TgCustomer { tgId: string; name: string; username: string | null }

function loadTgCustomer(): TgCustomer | null {
  try { return JSON.parse(localStorage.getItem("tg_customer") || "null"); } catch { return null; }
}
function saveTgCustomer(c: TgCustomer) { localStorage.setItem("tg_customer", JSON.stringify(c)); }

async function createBookingSession(payload: {
  barberId: string; barberName: string; barberAddress: string;
  mapLink: string; barberPageLink: string; isTeam: boolean;
  teamBarberName: string | null; services: { name: string; price: number; duration: number }[];
  totalPrice: number; totalDuration: number; date: string; time: string;
  tgCustomer?: TgCustomer; clientPhone?: string;
}): Promise<{ sessionId: string; deepLink: string | null; status: string }> {
  const res = await fetch("/api/public/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error("Session creation failed");
  return res.json();
}
async function pollSession(sessionId: string): Promise<{ status: string; clientName?: string; clientTelegramId?: string; clientTelegramUsername?: string }> {
  const res = await fetch(`/api/public/sessions/${sessionId}`);
  if (!res.ok) throw new Error("Poll failed");
  return res.json();
}

function BookingModal({ selectedServices, totalDuration, isTeam, barberId, profile, onClose }: {
  selectedServices: ServiceItem[]; totalDuration: number; isTeam: boolean; barberId: string; profile: ProfileData; onClose: () => void;
}) {
  const [step, setStep] = useState<BookingStep>("time");
  const [dateOpt, setDateOpt] = useState<DateOpt>("today");
  const [selectedBarber, setSelectedBarber] = useState<string | null>(isTeam ? null : "solo");
  const [selectedTime, setSelectedTime] = useState<string | null>(null);
  const [clientName, setClientName] = useState("");
  const [clientPhone, setClientPhone] = useState("+998 ");
  const [submitting, setSubmitting] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const botUsername = useBotUsername();
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => { if (pollingRef.current) { clearInterval(pollingRef.current); pollingRef.current = null; } }, []);
  useEffect(() => () => stopPolling(), [stopPolling]);

  function getTeamBarberName() {
    if (!isTeam || !selectedBarber || selectedBarber === "any" || selectedBarber === "solo") return null;
    return TEAM_BARBERS.find(b => b.id === selectedBarber)?.name || null;
  }

  async function handleBookingSubmit() {
    if (!clientName.trim() || !selectedTime || submitting) return;
    setSubmitting(true);
    try {
      const tgCustomer = loadTgCustomer();
      const services = selectedServices.map(s => ({ name: s.name, price: s.price, duration: s.duration }));
      const totalPrice = selectedServices.reduce((a, s) => a + s.price, 0);

      const trimmedPhone = clientPhone.trim();
      const result = await createBookingSession({
        barberId: barberId || "demo", barberName: profile.name,
        barberAddress: profile.address, mapLink: profile.mapLink,
        barberPageLink: `${APP_ORIGIN}/barber-uz`, isTeam, teamBarberName: getTeamBarberName(),
        services, totalPrice, totalDuration, date: dateOpt, time: selectedTime,
        tgCustomer: tgCustomer || undefined,
        clientPhone: trimmedPhone.length > 5 ? trimmedPhone : undefined,
      });
      if (result.status === "confirmed") { setStep("done"); setSubmitting(false); return; }

      setSessionId(result.sessionId);
      if (result.deepLink) window.location.href = result.deepLink;
      setStep("verifying"); setSubmitting(false);
      pollingRef.current = setInterval(async () => {
        try {
          const poll = await pollSession(result.sessionId);
          if (poll.status === "confirmed") {
            stopPolling();
            if (poll.clientTelegramId) saveTgCustomer({ tgId: poll.clientTelegramId, name: poll.clientName || clientName, username: poll.clientTelegramUsername || null });
            setStep("done");
          } else if (poll.status === "expired") { stopPolling(); setStep("info"); }
        } catch {}
      }, 3000);
    } catch { setSubmitting(false); }
  }

  const totalPrice = selectedServices.reduce((acc, s) => acc + s.price, 0);
  const barberSlots = isTeam
    ? TEAM_BARBERS.map(b => ({ barber: b, slots: generateSlots(totalDuration, b.busy) }))
    : [{ barber: null, slots: generateSlots(totalDuration, SOLO_BUSY) }];

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center">
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={step !== "done" ? onClose : undefined} />
      <motion.div initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }} transition={{ type: "spring", damping: 30, stiffness: 280 }}
        className="relative w-full max-w-md bg-card rounded-t-3xl z-10 max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mt-3 shrink-0" />
        <div className="flex items-center gap-3 px-5 py-4 shrink-0 border-b border-white/6">
          {step === "info" && <button onClick={() => setStep("time")} className="w-8 h-8 rounded-xl bg-white/5 flex items-center justify-center shrink-0"><ArrowLeft className="w-4 h-4" /></button>}
          <div className="flex-1">
            {step === "time" && <h2 className="font-bold text-base">Vaqt tanlash</h2>}
            {step === "info" && <h2 className="font-bold text-base">Bronni tasdiqlash</h2>}
            {step === "verifying" && <h2 className="font-bold text-base text-[#2AABEE]">Telegram tasdiq...</h2>}
            {step === "done" && <h2 className="font-bold text-base text-emerald-400">Bron tasdiqlandi!</h2>}
          </div>
          {step !== "done" && <button onClick={onClose} className="w-8 h-8 rounded-xl bg-white/5 flex items-center justify-center shrink-0"><X className="w-4 h-4" /></button>}
        </div>
        <div className="overflow-y-auto flex-1 px-5 pb-8">
          {step !== "done" && (
            <div className="bg-primary/6 border border-primary/12 rounded-2xl px-4 py-3 mt-4 mb-5 flex items-center justify-between gap-3">
              <div className="flex flex-wrap gap-1.5 flex-1">
                {selectedServices.map(s => <span key={s.id} className="text-xs px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/20">{s.name}</span>)}
              </div>
              <div className="text-right shrink-0">
                <p className="text-xs text-muted-foreground flex items-center gap-1 justify-end"><Clock className="w-3 h-3" /> {formatDur(totalDuration)}</p>
                <p className="text-sm font-bold text-primary">{formatPriceShort(totalPrice)}k</p>
              </div>
            </div>
          )}
          <AnimatePresence mode="wait">
            {step === "time" && (
              <motion.div key="time" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}>
                <div className="flex gap-2 mb-5">
                  {(["today", "tomorrow"] as DateOpt[]).map(d => (
                    <button key={d} onClick={() => setDateOpt(d)}
                      className={`flex-1 py-2.5 rounded-xl text-xs font-semibold border transition-all ${dateOpt === d ? "bg-primary/15 border-primary/30 text-primary" : "bg-white/4 border-white/8 text-muted-foreground"}`}>
                      {d === "today" ? "📅 Bugun" : "📅 Ertaga"}
                    </button>
                  ))}
                  <button onClick={() => setDateOpt("custom")}
                    className={`flex-1 py-2.5 rounded-xl text-xs font-semibold border transition-all ${dateOpt === "custom" ? "bg-primary/15 border-primary/30 text-primary" : "bg-white/4 border-white/8 text-muted-foreground"}`}>Boshqa</button>
                </div>
                {isTeam ? (
                  <div className="space-y-4">
                    <div className={`rounded-2xl border p-4 transition-all ${selectedBarber === "any" ? "border-primary/30 bg-primary/6" : "border-white/8 bg-white/3"}`}>
                      <div className="flex items-center gap-3 mb-3">
                        <div className="w-12 h-12 rounded-full bg-white/8 border border-white/10 flex items-center justify-center text-xl shrink-0">👥</div>
                        <div><p className="font-semibold text-sm">Istalgan barber</p><p className="text-xs text-muted-foreground">Birinchi bo'sh usta qabul qiladi</p></div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {generateSlots(totalDuration, SOLO_BUSY.slice(0, 2)).map(slot => (
                          <button key={slot} onClick={() => { setSelectedBarber("any"); setSelectedTime(slot); }}
                            className={`px-3.5 py-2 rounded-xl text-sm font-semibold border transition-all ${selectedBarber === "any" && selectedTime === slot ? "border-primary bg-primary/20 text-primary" : "border-white/12 bg-background/50 text-muted-foreground hover:bg-white/8"}`}>
                            {slot}
                          </button>
                        ))}
                      </div>
                    </div>
                    {barberSlots.map(({ barber, slots }) => barber && (
                      <div key={barber.id} className={`rounded-2xl border p-4 transition-all ${selectedBarber === barber.id ? "border-primary/30 bg-primary/6" : "border-white/8 bg-white/3"}`}>
                        <div className="flex items-center gap-3 mb-3">
                          <BarbAvatar barber={barber} size="md" />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-0.5">
                              <p className="font-semibold text-sm">{barber.name}</p>
                              <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${DARAJA_CLS[barber.daraja]}`}>{DARAJA_LABEL[barber.daraja]}</span>
                            </div>
                            <p className="text-xs text-muted-foreground truncate">{barber.speciality.join(" · ")}</p>
                          </div>
                        </div>
                        {slots.length === 0
                          ? <p className="text-xs text-muted-foreground/50">Bo'sh vaqt yo'q</p>
                          : <div className="flex flex-wrap gap-2">
                              {slots.slice(0, 8).map(slot => (
                                <button key={slot} onClick={() => { setSelectedBarber(barber.id); setSelectedTime(slot); }}
                                  className={`px-3.5 py-2 rounded-xl text-sm font-semibold border transition-all ${selectedBarber === barber.id && selectedTime === slot ? "border-primary bg-primary/20 text-primary" : "border-white/12 bg-background/50 text-muted-foreground hover:bg-white/8"}`}>
                                  {slot}
                                </button>
                              ))}
                            </div>
                        }
                      </div>
                    ))}
                  </div>
                ) : (
                  <div>
                    <p className="text-sm font-semibold text-muted-foreground mb-3">Bo'sh vaqtlar:</p>
                    {barberSlots[0].slots.length === 0
                      ? <div className="text-center py-10 border border-dashed border-white/10 rounded-2xl text-muted-foreground text-sm">Bu kun bo'sh vaqt yo'q 😔</div>
                      : <div className="flex flex-wrap gap-2">
                          {barberSlots[0].slots.map(slot => (
                            <button key={slot} onClick={() => setSelectedTime(slot)}
                              className={`px-4 py-2.5 rounded-xl text-sm font-semibold border transition-all ${selectedTime === slot ? "border-primary bg-primary/20 text-primary" : "border-white/12 bg-background/50 text-muted-foreground hover:bg-white/8"}`}>
                              {slot}
                            </button>
                          ))}
                        </div>
                    }
                  </div>
                )}
                <button onClick={() => selectedTime && setStep("info")} disabled={!selectedTime}
                  className="w-full py-3.5 rounded-2xl bg-primary text-black font-bold text-base mt-6 disabled:opacity-30 shadow-lg shadow-primary/20">
                  Davom etish →
                </button>
              </motion.div>
            )}
            {step === "info" && (
              <motion.div key="info" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}>
                <p className="text-sm text-muted-foreground mb-5">Telegram bot bron ma'lumotlarini tasdiqlaydi</p>
                <div className="bg-white/4 border border-white/8 rounded-2xl px-4 py-3 mb-5 flex items-center gap-3">
                  <Clock className="w-4 h-4 text-primary shrink-0" />
                  <div>
                    <p className="text-xs text-muted-foreground">Tanlangan vaqt</p>
                    <p className="text-sm font-bold">{dateOpt === "today" ? "Bugun" : "Ertaga"}, soat {selectedTime}</p>
                    {isTeam && selectedBarber && selectedBarber !== "any" && <p className="text-xs text-primary">{TEAM_BARBERS.find(b => b.id === selectedBarber)?.name}</p>}
                  </div>
                </div>
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="text-sm font-semibold text-muted-foreground">Ismingiz *</label>
                    <input value={clientName} onChange={e => setClientName(e.target.value)} placeholder="Sardor"
                      className="w-full h-12 px-4 rounded-2xl bg-white/5 border border-white/8 text-sm focus:outline-none focus:border-primary/50" />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-sm font-semibold text-muted-foreground">Telefon</label>
                    <input value={clientPhone} onChange={e => setClientPhone(e.target.value)} inputMode="tel"
                      className="w-full h-12 px-4 rounded-2xl bg-white/5 border border-white/8 text-sm focus:outline-none focus:border-primary/50" />
                  </div>
                  <div className="bg-[#2AABEE]/8 border border-[#2AABEE]/20 rounded-2xl px-4 py-3">
                    <p className="text-xs text-[#2AABEE]/80 flex items-center gap-1.5"><Send className="w-3.5 h-3.5 shrink-0" /> Telegram bot bron tasdiqlaydi</p>
                  </div>
                  <button onClick={handleBookingSubmit} disabled={!clientName.trim() || submitting}
                    className="w-full h-12 rounded-2xl bg-[#2AABEE] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-30 text-sm">
                    {submitting ? <><span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> Yuklanmoqda...</> : <><Send className="w-4 h-4" /> Telegram orqali tasdiqlash</>}
                  </button>
                </div>
              </motion.div>
            )}
            {step === "verifying" && (
              <motion.div key="verifying" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} className="text-center py-10">
                <div className="w-20 h-20 rounded-3xl bg-[#2AABEE]/10 border border-[#2AABEE]/20 flex items-center justify-center text-4xl mx-auto mb-5">💬</div>
                <h2 className="text-lg font-bold mb-1">Telegram bot kutilmoqda</h2>
                <p className="text-sm text-muted-foreground mb-6">Telegram botda <b>✅ Ha, boraman</b> tugmasini bosing</p>
                <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground mb-6">
                  {[0, 0.2, 0.4].map((d, i) => <span key={i} className="w-2 h-2 bg-primary rounded-full animate-pulse" style={{ animationDelay: `${d}s` }} />)}
                  <span className="ml-1">Tasdiq kutilmoqda</span>
                </div>
                {sessionId && (
                  <button onClick={() => { window.location.href = `tg://resolve?domain=${botUsername}&start=booking_${sessionId}`; }}
                    className="w-full h-12 rounded-2xl bg-[#2AABEE]/15 border border-[#2AABEE]/30 text-[#2AABEE] font-semibold text-sm flex items-center justify-center gap-2 mb-3">
                    <Send className="w-4 h-4" /> Telegram botni qayta ochish
                  </button>
                )}
                <button onClick={() => { stopPolling(); setStep("info"); }} className="text-xs text-muted-foreground underline">Bekor qilish</button>
              </motion.div>
            )}
            {step === "done" && (
              <motion.div key="done" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} className="text-center py-8">
                <div className="w-24 h-24 rounded-3xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-5xl mx-auto mb-5">✅</div>
                <h2 className="text-xl font-bold mb-1">Bron qabul qilindi!</h2>
                <div className="bg-white/4 border border-white/8 rounded-2xl px-4 py-3 my-5 text-left">
                  <p className="text-xs text-muted-foreground mb-1">Bron ma'lumotlari</p>
                  <p className="text-sm font-semibold">{dateOpt === "today" ? "Bugun" : "Ertaga"}, soat {selectedTime}</p>
                  <p className="text-xs text-muted-foreground mt-2">{selectedServices.map(s => s.name).join(", ")}</p>
                </div>
                <button onClick={onClose} className="w-full h-12 rounded-2xl bg-primary text-black font-bold shadow-lg shadow-primary/20">Yopish</button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </motion.div>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// CUSTOMER VIEW — preview mode
// ──────────────────────────────────────────────────────────────────────────────

export function CustomerView({ profile, services, isTeam, barberId, previewMode }: {
  profile: ProfileData; services: ServiceItem[]; isTeam: boolean; barberId: string;   previewMode?: boolean;
}) {
  const { lang } = useTranslation();
  const [previewTab, setPreviewTab] = useState<"asosiy" | "xizmatlar">("asosiy");
  const [activeCat, setActiveCat] = useState("all");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bookingOpen, setBookingOpen] = useState(false);
  const [detailSvc, setDetailSvc] = useState<ServiceItem | null>(null);
  const [previewWarn, setPreviewWarn] = useState(false);

  const liveServices = services.filter(s => s.isActive !== false);
  const visibleCatIds = new Set(liveServices.map(s => s.categoryId).filter(Boolean));
  const { data: cvCategories = [] } = useListCategories();
  const catChips = [{ id: "all", label: pick(lang, "Hammasi", "Все") }, ...cvCategories.filter((c: ServiceCategory) => visibleCatIds.has(c.id)).map((c: ServiceCategory) => ({ id: c.id, label: categoryLabel(lang, c.name) }))];
  const filtered = activeCat === "all" ? liveServices : liveServices.filter(s => s.categoryId === activeCat);
  const selectedServices = services.filter(s => selectedIds.includes(s.id));

  function calcTotal() {
    let dur = 0, price = 0;
    selectedServices.forEach(s => { dur += s.duration; price += s.price; });
    services.filter(s => s.comboIds).forEach(combo => {
      if (combo.comboIds!.every(id => selectedIds.includes(id)) && combo.comboPrice) {
        const orig = combo.comboIds!.reduce((acc, id) => acc + (services.find(s => s.id === id)?.price ?? 0), 0);
        price -= (orig - combo.comboPrice);
      }
    });
    return { dur, price };
  }

  const { dur: totalDur, price: totalPrice } = calcTotal();
  function toggleService(id: string) { setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]); }

  const COVER_GRAD = ["from-primary/50 via-primary/20 to-transparent", "from-amber-600/50 via-amber-600/20 to-transparent", "from-emerald-600/50 via-emerald-600/20 to-transparent", "from-violet-600/50 via-violet-600/20 to-transparent"];
  const gradIdx = profile.name.charCodeAt(0) % COVER_GRAD.length;
  const coverImage = profile.galleryImages[0] || "";

  const dayNames = weekdayNames(lang);
  const workDaysLabel = profile.workDays.length > 0
    ? profile.workDays.map(k => {
        const i = DAYS.findIndex(d => d.key === k);
        return i >= 0 ? dayNames[i] : k;
      }).join(", ")
    : null;

  return (
    <div className="pb-28 -mx-4">
      {/* Hero — cover image + avatar inside */}
      <div className="relative">
        <div className="w-full h-44 relative overflow-hidden">
          {coverImage
            ? <img src={coverImage} className="w-full h-full object-cover" />
            : <div className="w-full h-full bg-zinc-950">
                <div className={`absolute inset-0 bg-gradient-to-br ${COVER_GRAD[gradIdx]} opacity-60`} />
              </div>
          }
          <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent" />
          <div className="absolute bottom-3 left-4">
            <div className="w-20 h-20 rounded-full border-4 border-black/50 overflow-hidden bg-zinc-900 flex items-center justify-center shadow-2xl shadow-black/60">
              {profile.avatarUrl
                ? <img src={profile.avatarUrl} className="w-full h-full object-cover" />
                : <span className="text-3xl font-bold text-primary uppercase">{profile.name.charAt(0) || "?"}</span>
              }
            </div>
          </div>
        </div>
      </div>

      {/* Name + bio */}
      <div className="px-4 pt-3 pb-3">
        <h1 className="text-2xl font-display font-bold text-foreground mb-0.5">{profile.pageName.trim() || profile.brandName || profile.name}</h1>
        {profile.bio && <p className="text-sm text-muted-foreground leading-relaxed">{profile.bio}</p>}
      </div>

      {/* Gallery strip — always above tabs (1+ images) */}
      {profile.galleryImages.length > 0 && (
        <div className="overflow-x-auto scrollbar-hide pb-3">
          <div className="flex gap-2.5 px-4">
            {profile.galleryImages.map((src, i) => (
              <div key={i} className="relative shrink-0 w-40 h-28 rounded-2xl overflow-hidden border border-white/8">
                <img src={src} className="w-full h-full object-cover" alt="" />
                {i === 0 && <div className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 bg-primary/80 text-black text-[9px] font-bold rounded-full">{pick(lang, "Muqova", "Обложка")}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="px-4 pb-1">
        <PageTabs
          value={previewTab}
          onChange={setPreviewTab}
          items={[
            { key: "asosiy", label: pick(lang, "🏠 Asosiy", "🏠 Основное") },
            { key: "xizmatlar", label: pick(lang, "📋 Xizmatlar", "📋 Услуги") },
          ]}
        />
      </div>

      {/* Tab content */}
      <AnimatePresence mode="wait">
        {previewTab === "asosiy" && (
          <motion.div key="asosiy" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} transition={{ duration: 0.18 }}>
            <div className="px-4 pt-4 space-y-5">
              {/* Speciality chips */}
              <SpecialtyTags value={profile.speciality} heading={pick(lang, "Mutaxassislik", "Специализация")} />

              {/* 🕐 Ish vaqti */}
              {(workDaysLabel || profile.workStart) && (
                <div>
                  <div className="flex items-center gap-2 mb-2.5">
                    <span className="text-sm">🕐</span>
                    <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">{pick(lang, "Ish vaqti", "Время работы")}</span>
                    <div className="flex-1 h-px bg-white/6" />
                  </div>
                  <div className="flex items-center justify-between bg-white/4 border border-white/8 rounded-2xl px-4 py-3">
                    <div className="flex items-center gap-2.5">
                      <Clock className="w-4 h-4 text-primary/70 shrink-0" />
                      <div>
                        <p className="text-[10px] text-muted-foreground/50 mb-0.5">{pick(lang, "Kun", "День")}</p>
                        <p className="text-xs text-foreground font-medium">{workDaysLabel || "—"}</p>
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] text-muted-foreground/50 mb-0.5">{pick(lang, "Soat", "Часы")}</p>
                      <p className="text-xs text-foreground font-medium">{profile.workStart}–{profile.workEnd}</p>
                    </div>
                  </div>
                  {profile.lunchEnabled && profile.lunchStart && profile.lunchEnd && (
                    <div className="flex items-center gap-2 mt-2 px-4 py-2.5 bg-white/3 border border-white/6 rounded-2xl">
                      <span className="text-sm">🍽</span>
                      <span className="text-xs text-muted-foreground">{pick(lang, "Tushlik tanaffus", "Обеденный перерыв")}: {profile.lunchStart}–{profile.lunchEnd}</span>
                    </div>
                  )}
                </div>
              )}

              {/* 📞 Aloqa */}
              {profile.phoneVisible && profile.phone && (
                <div>
                  <div className="flex items-center gap-2 mb-2.5">
                    <span className="text-sm">📞</span>
                    <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">{pick(lang, "Aloqa", "Контакты")}</span>
                    <div className="flex-1 h-px bg-white/6" />
                  </div>
                  <a
                    href={`tel:${profile.phone}`}
                    className="flex items-center gap-3 px-4 py-3 rounded-2xl bg-emerald-500/8 border border-emerald-500/20 text-emerald-400 text-sm font-semibold hover:bg-emerald-500/15 transition-colors"
                  >
                    <Phone className="w-4 h-4 shrink-0" />
                    <span>{pick(lang, "Qo'ng'iroq qilish", "Позвонить")}</span>
                    <span className="ml-auto text-xs text-emerald-400/70">{profile.phone}</span>
                  </a>
                </div>
              )}

              {/* 📍 Manzil */}
              {(profile.latitude && profile.longitude) ? (
                <div>
                  <div className="flex items-center gap-2 mb-2.5">
                    <span className="text-sm">📍</span>
                    <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">{pick(lang, "Manzil", "Адрес")}</span>
                    <div className="flex-1 h-px bg-white/6" />
                  </div>
                  <div className="space-y-2">
                    <div className="rounded-2xl overflow-hidden border border-white/8" style={{ height: 140 }}>
                      <iframe
                        src={osmPreviewUrl(profile.latitude, profile.longitude)}
                        className="w-full h-full"
                        style={{ border: 0, pointerEvents: "none" }}
                        scrolling="no"
                        loading="lazy"
                        title="Joylashuv"
                      />
                    </div>
                    {profile.address && (
                      <p className="text-xs text-muted-foreground px-0.5 flex items-center gap-1.5">
                        <MapPin className="w-3 h-3 shrink-0 text-primary/60" />
                        <span className="truncate">{profile.address}</span>
                      </p>
                    )}
                    <a
                      href={safeUrl(profile.mapLink) || `https://www.google.com/maps?q=${profile.latitude},${profile.longitude}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-center gap-2 w-full py-2.5 rounded-2xl bg-card border border-white/8 text-xs font-semibold text-primary hover:border-primary/30 transition-colors"
                    >
                      <MapPin className="w-3.5 h-3.5" /> {pick(lang, "Xaritada ochish", "Открыть на карте")}
                    </a>
                  </div>
                </div>
              ) : profile.address ? (
                <div>
                  <div className="flex items-center gap-2 mb-2.5">
                    <span className="text-sm">📍</span>
                    <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">{pick(lang, "Manzil", "Адрес")}</span>
                    <div className="flex-1 h-px bg-white/6" />
                  </div>
                  {(() => {
                    const href = safeUrl(profile.mapLink);
                    const Tag = href ? "a" : "div";
                    const extraProps = href ? { href, target: "_blank" as const, rel: "noopener noreferrer" } : {};
                    return (
                      <Tag {...extraProps} className="block bg-card border border-white/8 rounded-2xl overflow-hidden hover:border-white/15 transition-colors">
                        <div className="h-16 bg-zinc-900 relative overflow-hidden">
                          <div className="absolute inset-0 opacity-15" style={{ backgroundImage: "linear-gradient(#4af 1px,transparent 1px),linear-gradient(90deg,#4af 1px,transparent 1px)", backgroundSize: "30px 30px" }} />
                          <div className="absolute inset-0 flex items-center justify-center">
                            <div className="w-5 h-5 rounded-full bg-primary shadow-lg shadow-primary/50 flex items-center justify-center"><div className="w-2 h-2 rounded-full bg-white" /></div>
                          </div>
                        </div>
                        <div className="px-4 py-3 flex items-center gap-2">
                          <MapPin className="w-4 h-4 text-primary shrink-0" />
                          <span className="text-sm text-foreground flex-1">{profile.address}</span>
                          {href && <span className="text-xs text-primary font-semibold">{pick(lang, "Ko'rish →", "Смотреть →")}</span>}
                        </div>
                      </Tag>
                    );
                  })()}
                </div>
              ) : null}

              {/* 🔗 Ijtimoiy tarmoqlar */}
              {(profile.telegram || profile.instagram) && (
                <div className="pb-2">
                  <div className="flex items-center gap-2 mb-2.5">
                    <span className="text-sm">🔗</span>
                    <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">{pick(lang, "Ijtimoiy tarmoqlar", "Соцсети")}</span>
                    <div className="flex-1 h-px bg-white/6" />
                  </div>
                  <div className="space-y-2">
                    {profile.telegram && (
                      <a href={`https://t.me/${profile.telegram.replace("@", "")}`} target="_blank" rel="noopener noreferrer"
                        className="flex items-center gap-2 px-4 py-2.5 rounded-full bg-[#2AABEE]/10 border border-[#2AABEE]/25 text-[#2AABEE] text-sm font-medium hover:bg-[#2AABEE]/20 transition-colors">
                        <Send className="w-3.5 h-3.5" /> {profile.telegram}
                      </a>
                    )}
                    {profile.instagram && (
                      <a href={`https://instagram.com/${profile.instagram.replace("@", "")}`} target="_blank" rel="noopener noreferrer"
                        className="flex items-center gap-2 px-4 py-2.5 rounded-full bg-gradient-to-r from-pink-500/10 to-violet-500/10 border border-pink-500/20 text-pink-400 text-sm font-medium hover:from-pink-500/20 hover:to-violet-500/20 transition-colors">
                        <Instagram className="w-3.5 h-3.5" /> {profile.instagram}
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        )}
        {previewTab === "xizmatlar" && (
          <motion.div key="xizmatlar" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
            <div className="px-4 pt-4">
              <div className="flex gap-2 overflow-x-auto pb-3 mb-4 scrollbar-hide">
                {catChips.map(c => (
                  <button key={c.id} onClick={() => setActiveCat(c.id)}
                    className={`shrink-0 px-3.5 py-2 rounded-full text-xs font-semibold border transition-all ${activeCat === c.id ? "bg-primary/15 border-primary/30 text-primary" : "bg-white/4 border-white/8 text-muted-foreground hover:text-foreground"}`}>
                    {c.label}
                  </button>
                ))}
              </div>
              <div className="space-y-3">
                {filtered.map(s => {
                  const isSelected = selectedIds.includes(s.id);
                  return (
                    <motion.div key={s.id} whileTap={{ scale: 0.985 }}>
                      <div className={`bg-card border rounded-2xl p-4 flex items-center gap-3 cursor-pointer transition-all ${isSelected ? "border-primary/40 bg-primary/6" : "border-white/6 hover:border-white/12"}`}
                        onClick={() => setDetailSvc(s)}>
                        <div className={`w-12 h-12 rounded-xl flex items-center justify-center text-2xl shrink-0 border ${isSelected ? "bg-primary/10 border-primary/20" : "bg-white/5 border-white/8"}`}>{serviceIcon({ ...s, category: cvCategories.find((c: ServiceCategory) => c.id === s.categoryId)?.name || s.category })}</div>
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold text-sm text-foreground">{s.name}</p>
                          <p className="text-xs text-muted-foreground">{serviceTime(s.duration, lang)} · <span className="text-foreground/80 font-medium">{formatPriceShort(s.price)} {pick(lang, "so'm", "сум")}</span></p>
                        </div>
                        <motion.button whileTap={{ scale: 0.9 }} onClick={e => { e.stopPropagation(); toggleService(s.id); }}
                          className={`w-9 h-9 rounded-xl flex items-center justify-center border transition-all shrink-0 ${isSelected ? "bg-primary text-black border-primary shadow-md shadow-primary/30" : "bg-white/5 border-white/12 text-muted-foreground hover:border-primary/40 hover:text-primary"}`}>
                          {isSelected ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                        </motion.button>
                      </div>
                    </motion.div>
                  );
                })}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Fixed bottom CTA */}
      <div className="fixed bottom-0 left-0 right-0 z-40">
        <div className="max-w-md mx-auto px-4 py-3 bg-zinc-900/90 backdrop-blur-md border-t border-zinc-700">
          <AnimatePresence mode="wait">
            {selectedIds.length > 0 ? (
              <motion.div key="active" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }} className="flex items-center gap-3">
                <div className="flex-1">
                  <p className="text-xs text-muted-foreground">{selectedIds.length} {pick(lang, "xizmat", "услуг")} · {serviceTime(totalDur, lang)}</p>
                  <p className="text-base font-bold text-foreground">{moneyLabel(lang, totalPrice)}</p>
                </div>
                <button
                  onClick={() => previewMode ? setPreviewWarn(true) : setBookingOpen(true)}
                  className="h-12 px-6 rounded-2xl bg-primary text-black font-bold text-sm shadow-xl shadow-primary/30 hover:bg-primary/90 transition-all shrink-0">
                  {pick(lang, "Bron qilish →", "Записаться →")}
                </button>
              </motion.div>
            ) : (
              <motion.div key="inactive" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                <button
                  onClick={() => previewMode ? setPreviewWarn(true) : setPreviewTab("xizmatlar")}
                  className="w-full h-12 rounded-2xl border border-amber-500/30 bg-zinc-800 text-white font-medium text-sm">
                  {pick(lang, "📅 Xizmat tanlash", "📅 Выбрать услугу")}
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Preview mode warning popup */}
      <AnimatePresence>
        {previewWarn && (
          <div className="fixed inset-0 z-50 flex items-end justify-center">
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setPreviewWarn(false)} />
            <motion.div initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 30, stiffness: 280 }}
              className="relative w-full max-w-md bg-card rounded-t-3xl z-10 border-t border-white/8 px-5 py-6"
              onClick={e => e.stopPropagation()}>
              <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mb-5" />
              <div className="flex flex-col items-center text-center gap-3">
                <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-500/25 flex items-center justify-center text-3xl">⚠️</div>
                <h3 className="text-base font-bold text-foreground">{pick(lang, "Bu ko'rish rejimi", "Это режим просмотра")}</h3>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  {pick(
                    lang,
                    "«Xizmat tanlash» tugmasi faqat mijozlaringiz uchun maxsus havola orqali kirganda ishlaydi.",
                    "Кнопка «Выбрать услугу» работает только когда клиент открывает вашу ссылку.",
                  )}
                </p>
                <button onClick={() => setPreviewWarn(false)}
                  className="mt-2 w-full py-3 rounded-2xl bg-white/8 border border-white/12 text-sm font-semibold text-foreground hover:bg-white/12 transition-colors">
                  {pick(lang, "Tushunarli", "Понятно")}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Service detail sheet */}
      <AnimatePresence>
        {detailSvc && (
          <div className="fixed inset-0 z-50 flex items-end justify-center">
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setDetailSvc(null)} />
            <motion.div initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }} transition={{ type: "spring", damping: 30, stiffness: 280 }}
              className="relative w-full max-w-md bg-card rounded-t-3xl z-10 border-t border-white/8" onClick={e => e.stopPropagation()}>
              <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mt-3 mb-1" />
              <div className="px-5 pb-10 pt-3">
                <div className="flex items-start gap-4 mb-4">
                  <div className="w-16 h-16 rounded-2xl bg-white/5 border border-white/8 flex items-center justify-center text-3xl shrink-0">{serviceIcon({ ...detailSvc, category: cvCategories.find((c: ServiceCategory) => c.id === detailSvc.categoryId)?.name || detailSvc.category })}</div>
                  <div className="flex-1">
                    <h3 className="font-bold text-xl text-foreground mb-0.5">{detailSvc.name}</h3>
                    <p className="text-sm text-muted-foreground">{serviceTime(detailSvc.duration, lang)} · {moneyLabel(lang, detailSvc.price)}</p>
                  </div>
                  <button onClick={() => setDetailSvc(null)} className="w-8 h-8 rounded-xl bg-white/5 flex items-center justify-center shrink-0"><X className="w-4 h-4" /></button>
                </div>
                {detailSvc.description && <p className="text-sm text-muted-foreground mb-4 leading-relaxed">{detailSvc.description}</p>}
                <p className="text-xs text-muted-foreground/50 text-center mb-4">{pick(lang, "ℹ️ Iltimos, belgilangan vaqtdan 5 daqiqa oldin keling", "ℹ️ Приходите за 5 минут до назначенного времени")}</p>
                <motion.button whileTap={{ scale: 0.98 }} onClick={() => { toggleService(detailSvc.id); setDetailSvc(null); }}
                  className={`w-full py-3.5 rounded-2xl font-bold text-base transition-all ${selectedIds.includes(detailSvc.id) ? "bg-white/6 border border-white/10 text-muted-foreground" : "bg-primary text-black shadow-xl shadow-primary/25 hover:bg-primary/90"}`}>
                  {selectedIds.includes(detailSvc.id) ? pick(lang, "✓ Tanlangan (bekor qilish)", "✓ Выбрано (отменить)") : pick(lang, "Tanlash →", "Выбрать →")}
                </motion.button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {bookingOpen && (
          <BookingModal selectedServices={selectedServices} totalDuration={totalDur} isTeam={isTeam} barberId={barberId} profile={profile} onClose={() => setBookingOpen(false)} />
        )}
      </AnimatePresence>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// MAIN PAGE
// ──────────────────────────────────────────────────────────────────────────────

export default function PersonalPage() {
  const { user } = useAuth();
  const { lang } = useTranslation();
  const { toast } = useToast();
  const isTeam = user?.mode === "team";

  const [tab, setTab] = useState<Tab>("asosiy");
  const tourStep = usePageTour();
  const [preview, setPreview] = useState(false);
  const [profile, setProfile] = useState<ProfileData>(EMPTY_PROFILE);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [loadingServices, setLoadingServices] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [savedKey, setSavedKey] = useState("");
  const [leaveOpen, setLeaveOpen] = useState(false);
  const leaving = useRef(false);
  const [, navigate] = useLocation();
  const [userSlug, setUserSlug] = useState(user?.username || "");

  useEffect(() => { setUserSlug(user?.username || ""); }, [user?.username]);

  useEffect(() => {
    if (tourStep === "link") setTab("qr");
  }, [tourStep]);

  useEffect(() => {
    if (sessionStorage.getItem(ONBOARDING_READY_KEY) !== "1") return;
    sessionStorage.removeItem(ONBOARDING_READY_KEY);
    const item = toast({ title: pick(lang, "Tabriklaymiz! Sahifangiz tayyor", "Поздравляем! Страница готова"), duration: 4000 });
    const timer = window.setTimeout(() => item.dismiss(), 4000);
    return () => window.clearTimeout(timer);
  }, [lang, toast]);

  useEffect(() => {
    let cancelled = false;
    setLoadingProfile(true);
    apiGet("/api/settings/profile")
      .then((data: Record<string, unknown>) => {
        if (cancelled) return;
        const next = apiToProfile(data);
        setProfile(next);
        setSavedKey(JSON.stringify(next));
        if (typeof data.username === "string" && data.username) {
          setUserSlug(data.username);
          try {
            const stored = JSON.parse(localStorage.getItem("barber_user") || "null");
            if (stored && typeof stored === "object") {
              stored.username = data.username;
              localStorage.setItem("barber_user", JSON.stringify(stored));
            }
          } catch { /* storage can be blocked */ }
        }
        setLoadingProfile(false);
      })
      .catch(() => { if (!cancelled) setLoadingProfile(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadingServices(true);
    apiGet("/api/services")
      .then((data: { services: Record<string, unknown>[] }) => { if (!cancelled) { setServices((data.services || []).map(apiToService)); setLoadingServices(false); } })
      .catch(() => { if (!cancelled) setLoadingServices(false); });
    return () => { cancelled = true; };
  }, []);

  function reloadServices() {
    setLoadingServices(true);
    apiGet("/api/services")
      .then((data: { services: Record<string, unknown>[] }) => { setServices((data.services || []).map(apiToService)); setLoadingServices(false); })
      .catch(() => setLoadingServices(false));
  }

  const dirty = savedKey !== "" && JSON.stringify(profile) !== savedKey;

  function rememberSaved(next: ProfileData) {
    setProfile(next);
    setSavedKey(JSON.stringify(next));
  }

  function noteSpecialitySaved(next: string[]) {
    setSavedKey((prev) => {
      if (!prev) return prev;
      const data = JSON.parse(prev) as ProfileData;
      data.speciality = next;
      return JSON.stringify(data);
    });
  }

  async function handleSave() {
    setSaving(true); setSaveMsg(null);
    try {
      const updated = await apiPut("/api/settings/profile", profileToApi(profile));
      rememberSaved(apiToProfile(updated));
      setSaveMsg({ type: "ok", text: pick(lang, "Muvaffaqiyatli saqlandi ✅", "Успешно сохранено ✅") });
      setTimeout(() => setSaveMsg(null), 2800);
      return true;
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      const text = code === "phone_invalid"
        ? pick(lang, "Telefon raqam noto‘g‘ri.", "Номер телефона указан неверно.")
        : code === "phone_taken"
          ? pick(lang, "Bu raqam boshqa hisobda yozilgan.", "Этот номер уже записан в другом аккаунте.")
          : pick(lang, "Saqlashda xatolik. Qayta urinib ko'ring.", "Не сохранилось. Попробуйте ещё раз.");
      setSaveMsg({ type: "err", text });
      return false;
    }
    finally { setSaving(false); }
  }

  function leavePage() {
    leaving.current = true;
    setLeaveOpen(false);
    navigate("/settings");
  }

  function askLeave() {
    if (dirty && !saving) {
      setLeaveOpen(true);
      return;
    }
    leavePage();
  }

  async function saveThenLeave() {
    const ok = await handleSave();
    if (ok) leavePage();
  }

  useEffect(() => {
    if (!dirty) return;
    window.history.pushState({ pageGuard: true }, "");
    const onPop = () => {
      if (leaving.current) return;
      setLeaveOpen(true);
      window.history.pushState({ pageGuard: true }, "");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [dirty]);

  const pageTitle = isTeam ? pick(lang, "🌐 Barbershop sahifasi", "🌐 Страница барбершопа") : pick(lang, "🌐 Mening sahifam", "🌐 Моя страница");
  const TABS: { id: Tab; label: string }[] = [
    { id: "asosiy", label: pick(lang, "🏠 Asosiy", "🏠 Основное") },
    { id: "xizmatlar", label: pick(lang, "📋 Xizmatlar", "📋 Услуги") },
    { id: "qr", label: pick(lang, "🔗 QR & Link", "🔗 QR и ссылка") },
  ];

  return (
    <Layout hideBottomNav>
      {/* Page header */}
      <div className="flex items-center gap-3 mb-4">
        <button
          type="button"
          onClick={askLeave}
          className="w-10 h-10 rounded-2xl bg-card border border-white/8 flex items-center justify-center hover:bg-white/5 transition-colors shrink-0"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-display font-bold text-foreground flex-1 truncate">{pageTitle}</h1>
        {preview ? (
          <button
            onClick={() => setPreview(false)}
            className="flex items-center gap-1.5 h-9 px-3 rounded-2xl text-xs font-semibold border transition-all shrink-0 bg-amber-500/15 border-amber-500/30 text-amber-400"
          >
            <Eye className="w-3.5 h-3.5" />
            {pick(lang, "Tahrirlash", "Редактировать")}
          </button>
        ) : (
          <LanguageSwitcher />
        )}
      </div>

      {!preview && (
        <div className="flex items-center gap-2 mb-4">
          <Eye className="w-4 h-4 shrink-0 text-muted-foreground" />
          <p className="flex-1 min-w-0 text-[11px] leading-snug text-muted-foreground">
            {pick(lang, "Ko'rish rejimi - mijoz qanday ko'radi", "Режим просмотра — как видит клиент")}
          </p>
          <ArrowRight className="w-4 h-4 shrink-0 text-primary" />
          <button
            onClick={() => setPreview(true)}
            className="h-9 px-3 rounded-2xl text-xs font-semibold shrink-0 bg-primary text-primary-foreground"
          >
            {pick(lang, "Ko'rish", "Смотреть")}
          </button>
        </div>
      )}

      <AnimatePresence>
        {saveMsg?.type === "err" && (
          <motion.div initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }}
            className="mb-4 px-4 py-3 rounded-2xl text-sm font-semibold bg-destructive/12 border border-destructive/25 text-destructive">
            {saveMsg.text}
          </motion.div>
        )}
      </AnimatePresence>

      {preview ? (
        <>
          <div className="sticky top-0 z-30 -mx-4 px-4 py-2.5 mb-0 bg-amber-500/10 border-b border-amber-500/20 backdrop-blur-md flex items-center justify-between">
            <p className="text-xs text-amber-400 font-semibold">{pick(lang, "👁 Ko'rish rejimi — mijoz qanday ko'radi", "👁 Просмотр — как видит клиент")}</p>
            <button onClick={() => setPreview(false)} className="text-xs text-amber-300 font-bold underline underline-offset-2">{pick(lang, "← Tahrirlash", "← Редактировать")}</button>
          </div>
          <CustomerView profile={profile} services={services} isTeam={isTeam} barberId={user?.id || ""} previewMode={true} />
        </>
      ) : (
        <>
          {/* During the page tour the tab must appear in its finished place, not jump down after the profile loads. */}
          {(!loadingProfile || tourStep === "qr" || tourStep === "link") && (
            <>
              <GalleryStripEdit images={profile.galleryImages} onChange={imgs => setProfile(p => ({ ...p, galleryImages: imgs }))} />
              <CompletionBar profile={profile} />
            </>
          )}

          {/* Sticky tab bar */}
          <div className="sticky top-0 z-30 -mx-4 px-4 pt-2 pb-3 mb-4 bg-background/95 backdrop-blur-md">
            <PageTabs
              value={tab}
              tourKey="qr"
              onChange={(key) => {
                setTab(key);
                if (key === "qr") advancePageTour("qr");
              }}
              items={TABS.map((t) => ({ key: t.id, label: t.label }))}
            />
            <AnimatePresence>
              {saveMsg?.type === "ok" && (
                <motion.p
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  className="pointer-events-none mt-2 text-center text-sm font-semibold text-emerald-400"
                >
                  {saveMsg.text}
                </motion.p>
              )}
            </AnimatePresence>
          </div>

          <AnimatePresence mode="wait">
            {tab === "asosiy" && (
              <motion.div key="asosiy" initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -10 }}>
                {loadingProfile
                  ? <FormSkeleton />
                  : <AsosiyTab profile={profile} onChange={setProfile} onSave={handleSave} onSpecialitySaved={noteSpecialitySaved} saving={saving} />
                }
              </motion.div>
            )}
            {tab === "xizmatlar" && (
              <motion.div key="xizmatlar" initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -10 }}>
                {loadingServices
                  ? <FormSkeleton />
                  : <XizmatlarTab services={services} onReload={reloadServices} />
                }
              </motion.div>
            )}
            {tab === "qr" && (
              <motion.div key="qr" initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -10 }}>
                <PageLinkPanel
                  userSlug={userSlug}
                  displayName={profile.pageName.trim() || profile.brandName || profile.name || "Barber"}
                  onSlugChange={setUserSlug}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}

      {leaveOpen && (
        <div className="fixed inset-0 z-[10000] flex items-center justify-center px-4">
          <button type="button" aria-label={pick(lang, "Yopish", "Закрыть")} className="absolute inset-0 bg-black/60" onClick={() => setLeaveOpen(false)} />
          <div className="relative w-full max-w-sm rounded-2xl border border-white/10 bg-[#1a1a1f] p-4">
            <h2 className="text-lg font-bold text-foreground">{pick(lang, "Saqlanmagan o‘zgarishlar bor", "Есть несохранённые изменения")}</h2>
            <p className="mt-2 text-sm leading-snug text-muted-foreground">
              {pick(lang, "Kiritgan o‘zgarishlaringiz saqlanmadi. Davom etishdan oldin saqlaysizmi?", "Изменения не сохранены. Сохранить перед выходом?")}
            </p>
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveThenLeave()}
              className="mt-4 h-12 w-full rounded-2xl bg-primary text-base font-extrabold text-black disabled:opacity-60"
            >
              {pick(lang, "Saqlash", "Сохранить")}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={leavePage}
              className="mt-2 h-12 w-full rounded-2xl border border-white/15 text-base font-bold text-foreground disabled:opacity-60"
            >
              {pick(lang, "Saqlamasdan chiqish", "Выйти без сохранения")}
            </button>
          </div>
        </div>
      )}

    </Layout>
  );
}
