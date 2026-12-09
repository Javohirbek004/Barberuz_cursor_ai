import { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Phone, Check, CheckCircle, XCircle, AlertTriangle, Pencil } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetClient,
  useUpdateBooking,
  useUpdateClient,
  getListBookingsQueryKey,
  getGetClientQueryKey,
  getListClientsQueryKey,
} from "@workspace/api-client-react";
import type { Booking } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { visitHasEnded } from "@/lib/booking-feed";
import { BookingStatusBadge, BotLinkPrompt, bookingLook, showsBotGap } from "@/components/BookingStatusBadge";
import { useAuth } from "@/hooks/useAuth";
import { noteFromBooking, parseBookingNotes } from "@/lib/booking-note";
import { useTranslation } from "@/i18n/LanguageContext";
import { moneyLabel, pick } from "@/i18n/pick";
import { NoShowConfirmModal } from "@/components/NoShowConfirmModal";

const UZ_SHORT_MONTHS = [
  "Yan","Fev","Mar","Apr","May","Iyn","Iyl","Avg","Sen","Okt","Noy","Dek",
];
const RU_SHORT_MONTHS = [
  "янв","фев","мар","апр","май","июн","июл","авг","сен","окт","ноя","дек",
];

function formatBookingDate(dateStr: string, lang: string): string {
  const today = new Date().toISOString().split("T")[0];
  if (dateStr === today) return pick(lang, "Bugun", "Сегодня");
  const d = new Date(dateStr);
  const months = lang === "ru" ? RU_SHORT_MONTHS : UZ_SHORT_MONTHS;
  return `${d.getDate()} ${months[d.getMonth()]}`;
}

/** Display and dial as +998XXXXXXXXX. */
function formatDialPhone(raw: string): { display: string; href: string } | null {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return null;
  const national = digits.startsWith("998") ? digits.slice(3) : digits;
  if (national.length < 9) return { display: raw.trim(), href: `tel:${raw.trim()}` };
  const e164 = `+998${national.slice(-9)}`;
  return { display: e164, href: `tel:${e164}` };
}

function SheetRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 min-h-[48px] py-3 border-b border-white/5 last:border-0">
      <span className="text-[13px] text-muted-foreground shrink-0">{label}</span>
      <div className="min-w-0 text-right text-[13px] font-medium text-foreground leading-snug">
        {children}
      </div>
    </div>
  );
}

function PhoneRow({ phone, label }: { phone: string; label: string }) {
  const { lang } = useTranslation();
  const dial = formatDialPhone(phone);
  if (!dial) {
    return <SheetRow label={label}><span className="text-muted-foreground/40">—</span></SheetRow>;
  }
  return (
    <SheetRow label={label}>
      <a
        href={dial.href}
        data-testid="call-client"
        aria-label={`${pick(lang, "Qo'ng'iroq qilish", "Позвонить")}: ${dial.display}`}
        className="inline-flex items-center justify-end gap-1.5 text-emerald-400 font-medium tabular-nums hover:underline underline-offset-4 decoration-emerald-400/50 active:opacity-80"
      >
        <Phone className="w-3.5 h-3.5 shrink-0" />
        {dial.display}
      </a>
    </SheetRow>
  );
}

// ── NoteSection — defined OUTSIDE BookingDetailModal so React never treats it
// as a new component type on parent re-render (which would unmount the textarea
// and dismiss the mobile keyboard on every keystroke).
interface NoteSectionProps {
  label: string;
  value: string;
  isEditing: boolean;
  isSaving: boolean;
  isSaved: boolean;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  placeholder: string;
  emptyLabel?: string;
  onEditEnter: () => void;
  onChange: (v: string) => void;
  onSave: () => void;
  onRevert: () => void;
}

function NoteSection({
  label, value, isEditing, isSaving, isSaved, textareaRef,
  placeholder, emptyLabel,
  onEditEnter, onChange, onSave, onRevert,
}: NoteSectionProps) {
  const { lang } = useTranslation();
  const blank = emptyLabel ?? pick(lang, "Eslatma qo'shilmagan", "Заметка не добавлена");
  return (
    <div className="py-4 border-b border-white/8">
      {/* Header row */}
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm font-semibold text-foreground">{label}</p>

        <AnimatePresence mode="wait">
          {isSaved ? (
            <motion.span
              key="saved"
              initial={{ opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              className="text-[11px] text-emerald-400 font-semibold flex items-center gap-1"
            >
              <CheckCircle className="w-3.5 h-3.5" /> {pick(lang, "Saqlandi", "Сохранено")}
            </motion.span>
          ) : isEditing ? (
            <motion.div
              key="actions"
              initial={{ opacity: 0, x: 8 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 8 }}
              transition={{ duration: 0.15 }}
              className="flex items-center gap-1.5"
            >
              <button
                onClick={onRevert}
                disabled={isSaving}
                className="w-8 h-8 rounded-xl bg-white/8 border border-white/12 flex items-center justify-center hover:bg-white/14 active:scale-95 transition-all disabled:opacity-40"
                aria-label={pick(lang, "Bekor qilish", "Отмена")}
              >
                <X className="w-4 h-4 text-muted-foreground" />
              </button>
              <button
                onClick={onSave}
                disabled={isSaving}
                className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center hover:bg-emerald-500/25 active:scale-95 transition-all disabled:opacity-40"
                aria-label={pick(lang, "Saqlash", "Сохранить")}
              >
                {isSaving
                  ? <span className="w-3 h-3 border-2 border-emerald-400/40 border-t-emerald-400 rounded-full animate-spin" />
                  : <Check className="w-4 h-4 text-emerald-400" />
                }
              </button>
            </motion.div>
          ) : (
            <motion.button
              key="edit-btn"
              initial={{ opacity: 0, x: 8 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 8 }}
              transition={{ duration: 0.15 }}
              onClick={onEditEnter}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/6 border border-white/10 hover:bg-white/10 active:scale-95 transition-all"
            >
              <Pencil className="w-3 h-3 text-muted-foreground" />
              <span className="text-[11px] text-muted-foreground font-medium">{pick(lang, "Tahrirlash", "Изменить")}</span>
            </motion.button>
          )}
        </AnimatePresence>
      </div>

      {/* Body: view text OR editable textarea */}
      <AnimatePresence mode="wait">
        {isEditing ? (
          <motion.textarea
            key="textarea"
            ref={textareaRef}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            rows={3}
            className="w-full bg-white/5 border border-primary/40 bg-white/[0.07] rounded-2xl px-4 py-3 text-sm text-foreground placeholder:text-muted-foreground/35 resize-none focus:outline-none focus:border-primary/60 transition-all"
          />
        ) : (
          <motion.div
            key="view"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            onClick={onEditEnter}
            className="w-full min-h-[72px] bg-white/4 border border-white/8 rounded-2xl px-4 py-3 cursor-text"
          >
            {value ? (
              <p className="text-sm text-foreground leading-relaxed whitespace-pre-wrap">{value}</p>
            ) : (
              <p className="text-sm text-muted-foreground/40 italic">{blank}</p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function BookingDetailModal({
  booking,
  onClose,
  onRefetch,
  onRefetchStats,
}: {
  booking: Booking;
  onClose: () => void;
  onRefetch: () => void;
  onRefetchStats?: () => void;
}) {
  const { toast } = useToast();
  const { lang } = useTranslation();
  const { user } = useAuth(false);

  // ── Client note (registered-client bookings) ──────────────────
  const [clientNote, setClientNote] = useState("");
  const [clientNoteEditing, setClientNoteEditing] = useState(false);
  const [clientNoteSaved, setClientNoteSaved] = useState(false);
  const clientNoteBase = useRef("");
  const clientTextareaRef = useRef<HTMLTextAreaElement>(null);

  // ── Booking note (quick / no-clientId bookings) ───────────────
  const [bookingNote, setBookingNote] = useState("");
  const [bookingNoteEditing, setBookingNoteEditing] = useState(false);
  const [bookingNoteSaved, setBookingNoteSaved] = useState(false);
  const bookingNoteBase = useRef("");
  const bookingTextareaRef = useRef<HTMLTextAreaElement>(null);

  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmNoShow, setConfirmNoShow] = useState(false);

  const { data: clientData } = useGetClient(
    booking.clientId ?? "",
    { query: { enabled: !!booking.clientId } },
  );

  const queryClient = useQueryClient();
  const updateBookingMut = useUpdateBooking();
  const updateClientMut = useUpdateClient();

  // Hide bottom nav while sheet is open
  useEffect(() => {
    document.body.classList.add("sheet-open");
    const nav = document.getElementById("bottom-nav-root");
    if (nav) nav.style.visibility = "hidden";
    return () => {
      document.body.classList.remove("sheet-open");
      if (nav) nav.style.visibility = "";
    };
  }, []);

  // Init client note value when data first arrives or after a confirmed save.
  // Do NOT reset clientNoteEditing here — editing state is managed exclusively
  // by enterClientEdit / handleClientNoteSave / handleClientNoteRevert so that
  // background refetches (triggered by onRefetch()) can't kill a mid-edit session.
  const clientNoteInitialized = useRef(false);
  useEffect(() => {
    if (clientData?.notes !== undefined) {
      const val = clientData.notes ?? "";
      clientNoteBase.current = val;
      if (!clientNoteInitialized.current) {
        // First load: seed the textarea from the client record (fallback: booking text)
        setClientNote(val || noteFromBooking(booking));
        clientNoteInitialized.current = true;
      }
      // Subsequent refetches (e.g. after onRefetch()): only update base snapshot so
      // revert works correctly, but leave any in-progress textarea content alone.
    }
  }, [clientData?.notes]);

  // Init booking note only when booking ID changes (no stale overwrite)
  useEffect(() => {
    const { userNotes } = parseBookingNotes(booking.notes ?? null);
    setBookingNote(userNotes);
    setBookingNoteEditing(false);
    bookingNoteBase.current = userNotes;
  }, [booking.id]);

  const { phone: parsedPhone } = parseBookingNotes(booking.notes ?? null);

  // ── Edit-mode entry (auto-focus textarea) ─────────────────────
  const enterClientEdit = () => {
    setClientNoteEditing(true);
    setTimeout(() => clientTextareaRef.current?.focus(), 60);
  };

  const enterBookingEdit = () => {
    setBookingNoteEditing(true);
    setTimeout(() => bookingTextareaRef.current?.focus(), 60);
  };

  // ── Save / revert handlers ────────────────────────────────────
  const handleClientNoteSave = () => {
    if (!booking.clientId) return;
    updateClientMut.mutate(
      { clientId: booking.clientId, data: { notes: clientNote } },
      {
        onSuccess: () => {
          clientNoteBase.current = clientNote;
          setClientNoteEditing(false);
          setClientNoteSaved(true);
          setTimeout(() => setClientNoteSaved(false), 2500);
          // Invalidate all bookings and this client so Dashboard, Calendar,
          // ClientDetail all reflect the updated note immediately.
          queryClient.invalidateQueries({ queryKey: getListBookingsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetClientQueryKey(booking.clientId!) });
          queryClient.invalidateQueries({ queryKey: getListClientsQueryKey() });
          onRefetch();
        },
      },
    );
  };

  const handleClientNoteRevert = () => {
    setClientNote(clientNoteBase.current);
    setClientNoteEditing(false);
  };

  const handleBookingNoteSave = () => {
    const encoded = parsedPhone
      ? `Tel: ${parsedPhone}\n${bookingNote}`.trim()
      : bookingNote.trim() || null;
    updateBookingMut.mutate(
      { bookingId: booking.id, data: { notes: encoded } },
      {
        onSuccess: () => {
          bookingNoteBase.current = bookingNote;
          setBookingNoteEditing(false);
          setBookingNoteSaved(true);
          setTimeout(() => setBookingNoteSaved(false), 2500);
          // Invalidate all bookings so Dashboard, Calendar all reflect the updated note.
          queryClient.invalidateQueries({ queryKey: getListBookingsQueryKey() });
          onRefetch();
        },
      },
    );
  };

  const handleBookingNoteRevert = () => {
    setBookingNote(bookingNoteBase.current);
    setBookingNoteEditing(false);
  };

  const refreshClientLists = () => {
    queryClient.invalidateQueries({ queryKey: getListClientsQueryKey() });
    if (booking.clientId) {
      queryClient.invalidateQueries({ queryKey: getGetClientQueryKey(booking.clientId) });
    }
  };

  // ── Booking status actions ─────────────────────────────────────
  const bookingPrice = Number(booking.price) || 0;

  const finishLocalStatus = (status: "completed" | "no_show") => {
    refreshClientLists();
    onClose();
    onRefetch();
    onRefetchStats?.();
    if (status === "completed") {
      toast({
        title: pick(lang, "✓ Muvaffaqiyatli yakunlandi", "✓ Успешно завершено"),
        description: pick(lang, `${booking.clientName} — ${bookingPrice.toLocaleString("uz-UZ")} so'm daromadga qo'shildi`, `${booking.clientName} — ${moneyLabel(lang, bookingPrice)} добавлено в доход`),
        duration: 3000,
      });
    } else {
      toast({ title: pick(lang, "Kelmadi", "Не пришёл"), description: pick(lang, "Bu bron daromadga qo'shilmadi", "Эта бронь не добавлена в доход") });
    }
  };

  const handleComplete = () => {
    updateBookingMut.mutate(
      { bookingId: booking.id, data: { status: "completed", price: bookingPrice } },
      {
        onSuccess: () => finishLocalStatus("completed"),
      },
    );
  };

  const handleNoShow = () => {
    updateBookingMut.mutate(
      { bookingId: booking.id, data: { status: "no_show" as "cancelled" } },
      {
        onSuccess: () => finishLocalStatus("no_show"),
      },
    );
  };

  const handleConfirmCancel = () => {
    updateBookingMut.mutate(
      { bookingId: booking.id, data: { status: "cancelled" } },
      {
        onSuccess: () => {
          refreshClientLists();
          onClose();
          onRefetch();
          onRefetchStats?.();
        },
      },
    );
  };

  const isBusy = updateBookingMut.isPending;
  const bookingStatus = booking.status as string;
  const look = bookingLook(booking);
  const isActive = bookingStatus !== "cancelled" && bookingStatus !== "auto_cancelled" && bookingStatus !== "completed" && bookingStatus !== "no_show";
  const needsReview = isActive && visitHasEnded(booking);
  const dateLabel = formatBookingDate(booking.date, lang);
  const phone = clientData?.phone ?? parsedPhone;
  const bookingLink = booking as { botLinked?: boolean };
  const botGap = showsBotGap({
    botLinked: bookingLink.botLinked === true || Boolean(clientData?.telegramId?.trim()),
  });

  return (
    <div className="fixed inset-0 z-[200] flex items-end">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
      />
      <motion.div
        initial={{ y: "100%" }}
        animate={{ y: 0 }}
        exit={{ y: "100%" }}
        transition={{ type: "spring", damping: 30, stiffness: 320 }}
        className="relative w-full bg-[#1a1a1f] rounded-t-3xl border-t border-x border-white/8 z-10 flex flex-col"
        style={{ maxHeight: "70vh" }}
      >
        <div className="flex justify-center pt-3 pb-1 flex-shrink-0">
          <div className="w-10 h-1 bg-white/20 rounded-full" />
        </div>

        <div className="overflow-y-auto flex-1 px-5 pb-6">
          {/* ── Section 1: Customer header ── */}
          <div className="flex items-center justify-between pt-3 pb-5 border-b border-white/8">
            <div className="flex-1 min-w-0 pr-3">
              <p className="text-[11px] text-muted-foreground mb-0.5 uppercase tracking-widest font-medium">{pick(lang, "Mijoz", "Клиент")}</p>
              <h2 className="text-xl font-bold text-foreground leading-tight truncate">
                {booking.clientName}
              </h2>
            </div>
            <button
              onClick={onClose}
              className="w-9 h-9 rounded-xl bg-white/8 flex items-center justify-center hover:bg-white/15 active:scale-95 transition-all flex-shrink-0"
            >
              <X className="w-4 h-4 text-muted-foreground" />
            </button>
          </div>

          {/* ── Section 2: Info grid ── */}
          <div className="py-1 border-b border-white/8">
            <SheetRow label={pick(lang, "Xizmat", "Услуга")}>{booking.serviceName ?? "—"}</SheetRow>
            <SheetRow label={pick(lang, "Vaqt", "Время")}>
              {`${dateLabel} • ${booking.startTime.slice(0, 5)} – ${booking.endTime.slice(0, 5)}`}
            </SheetRow>
            {phone
              ? <PhoneRow phone={phone} label={pick(lang, "Telefon", "Телефон")} />
              : <SheetRow label={pick(lang, "Telefon", "Телефон")}><span className="text-muted-foreground/40">—</span></SheetRow>}
            <SheetRow label={pick(lang, "Narxi", "Цена")}>
              <span className={`font-semibold tabular-nums ${look.key === "no_show" || look.key === "cancelled" ? "text-red-400/70 line-through" : "text-foreground/95"}`}>
                {moneyLabel(lang, bookingPrice)}
              </span>
            </SheetRow>
            <SheetRow label={pick(lang, "Holat", "Статус")}>
              <BookingStatusBadge booking={booking} />
            </SheetRow>
          </div>

          {/* ── Section 3: Note (view/edit toggle) ── */}
          {booking.clientId ? (
            <NoteSection
              label={pick(lang, "Mijoz haqida eslatma", "Заметка о клиенте")}
              value={clientNote}
              isEditing={clientNoteEditing}
              isSaving={updateClientMut.isPending}
              isSaved={clientNoteSaved}
              textareaRef={clientTextareaRef}
              placeholder={pick(lang, "Soch uzunligi, rang xohishi, maxsus talablar...", "Длина волос, пожелания по цвету, особые просьбы...")}
              onEditEnter={enterClientEdit}
              onChange={setClientNote}
              onSave={handleClientNoteSave}
              onRevert={handleClientNoteRevert}
            />
          ) : (
            <NoteSection
              label={pick(lang, "Bron eslatmasi", "Заметка к брони")}
              value={bookingNote}
              isEditing={bookingNoteEditing}
              isSaving={updateBookingMut.isPending}
              isSaved={bookingNoteSaved}
              textareaRef={bookingTextareaRef}
              placeholder={pick(lang, "Maxsus talablar, eslatmalar...", "Особые просьбы, заметки...")}
              onEditEnter={enterBookingEdit}
              onChange={setBookingNote}
              onSave={handleBookingNoteSave}
              onRevert={handleBookingNoteRevert}
            />
          )}

          <BotLinkPrompt
            show={botGap}
            clientId={booking.clientId}
            clientName={clientData?.name || booking.clientName}
            phone={phone}
            barberName={user?.name || ""}
            bookingDate={booking.date}
            bookingTime={booking.startTime}
          />

          {/* ── Section 4: Action buttons ── */}
          {needsReview && (
            <div className="pt-4 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setConfirmNoShow(true)}
                disabled={isBusy}
                data-testid="modal-kelmadi"
                className="flex items-center justify-center gap-1.5 h-10 rounded-xl border border-red-500/30 text-red-400 text-xs font-semibold hover:bg-red-500/10 active:scale-[0.98] transition-all disabled:opacity-40"
              >
                <XCircle className="w-3.5 h-3.5" />
                {pick(lang, "Kelmadi", "Не пришёл")}
              </button>
              <button
                type="button"
                onClick={handleComplete}
                disabled={isBusy}
                data-testid="modal-keldi"
                className="flex items-center justify-center gap-1.5 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 text-emerald-400 text-xs font-semibold hover:bg-emerald-500/25 active:scale-[0.98] transition-all disabled:opacity-40"
              >
                <CheckCircle className="w-3.5 h-3.5" />
                {isBusy ? "..." : pick(lang, "Keldi", "Пришёл")}
              </button>
            </div>
          )}

          {isActive && !needsReview && !confirmCancel && (
            <div className="pt-4 grid grid-cols-2 gap-3">
              <button
                onClick={() => setConfirmCancel(true)}
                disabled={isBusy}
                className="flex items-center justify-center gap-2 py-3.5 rounded-2xl border border-red-500/30 text-red-400 text-sm font-semibold hover:bg-red-500/10 active:scale-[0.98] transition-all disabled:opacity-40"
              >
                <XCircle className="w-4 h-4" />
                {pick(lang, "Bekor qilish", "Отменить")}
              </button>
              <button
                onClick={handleComplete}
                disabled={isBusy}
                className="flex items-center justify-center gap-2 py-3.5 rounded-2xl bg-emerald-500/15 border border-emerald-500/25 text-emerald-400 text-sm font-semibold hover:bg-emerald-500/25 active:scale-[0.98] transition-all disabled:opacity-40"
              >
                <CheckCircle className="w-4 h-4" />
                {isBusy ? "..." : pick(lang, "Yakunlandi", "Завершено")}
              </button>
            </div>
          )}

          {isActive && !needsReview && confirmCancel && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              className="pt-4"
            >
              <div className="bg-red-500/8 border border-red-500/20 rounded-2xl p-4 mb-3">
                <div className="flex items-center gap-2 mb-2">
                  <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0" />
                  <p className="text-sm font-semibold text-red-400">{pick(lang, "Bronni bekor qilasizmi?", "Отменить бронь?")}</p>
                </div>
                <p className="text-xs text-muted-foreground pl-6">
                  {pick(lang, `${booking.clientName} uchun ${booking.startTime.slice(0, 5)} da belgilangan bron o'chiriladi.`, `Бронь для ${booking.clientName} на ${booking.startTime.slice(0, 5)} будет отменена.`)}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={() => setConfirmCancel(false)}
                  className="py-3.5 rounded-2xl bg-white/8 border border-white/10 text-sm font-semibold text-foreground hover:bg-white/12 active:scale-[0.98] transition-all"
                >
                  {pick(lang, "Qaytish", "Назад")}
                </button>
                <button
                  onClick={handleConfirmCancel}
                  disabled={isBusy}
                  className="py-3.5 rounded-2xl bg-red-500/15 border border-red-500/25 text-red-400 text-sm font-semibold hover:bg-red-500/25 active:scale-[0.98] transition-all disabled:opacity-40"
                >
                  {isBusy ? "..." : pick(lang, "Ha, bekor qilish", "Да, отменить")}
                </button>
              </div>
            </motion.div>
          )}

          {!isActive && (
            <div className="mt-4 flex justify-center">
              <BookingStatusBadge booking={booking} />
            </div>
          )}
        </div>
      </motion.div>
      <NoShowConfirmModal
        open={confirmNoShow}
        busy={isBusy}
        onCancel={() => setConfirmNoShow(false)}
        onConfirm={() => {
          setConfirmNoShow(false);
          handleNoShow();
        }}
      />
    </div>
  );
}
