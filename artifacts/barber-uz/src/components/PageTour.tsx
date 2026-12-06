import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/i18n/LanguageContext";
import { isGreetShowing } from "@/lib/onboarding";
import { pick } from "@/i18n/pick";
import {
  finishPageTour,
  readPageTour,
  skipPageTour,
  writePageTour,
  type PageTourStep,
} from "@/lib/page-tour";

function fits(step: PageTourStep, location: string) {
  if (step === "settings") return location === "/dashboard" || location === "/";
  if (step === "mypage") return location === "/settings";
  return location.startsWith("/settings/page");
}

export function usePageTour() {
  const [step, setStep] = useState<PageTourStep | "">(readPageTour);
  useEffect(() => {
    const sync = () => setStep(readPageTour());
    window.addEventListener("barber-tour", sync);
    return () => window.removeEventListener("barber-tour", sync);
  }, []);
  return step;
}

export function PageTour() {
  const step = usePageTour();
  const [location, navigate] = useLocation();
  const { user, isLoading } = useAuth(false);
  const { lang } = useTranslation();
  const [ready, setReady] = useState(false);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [tipH, setTipH] = useState(0);

  useLayoutEffect(() => {
    if (!isGreetShowing()) {
      setReady(true);
      return;
    }
    const go = () => setReady(true);
    window.addEventListener("barber-greet-done", go);
    return () => window.removeEventListener("barber-greet-done", go);
  }, []);

  const team = user?.mode === "team" || user?.mode === "barber_member";
  useEffect(() => {
    if (isLoading || !user || !team) return;
    if (readPageTour()) writePageTour("");
  }, [isLoading, user, team]);

  const visible = ready && !!step && !isLoading && !!user && !team && fits(step, location);

  useEffect(() => {
    if (!ready || !step || isLoading || !user || team) return;
    if (fits(step, location)) return;
    if (step === "settings") navigate("/dashboard");
    else if (step === "mypage") navigate("/settings");
    else navigate("/settings/page");
  }, [ready, step, location, isLoading, user, team, navigate]);

  useEffect(() => {
    if (!visible || !step) return;
    let tries = 0;
    const id = window.setInterval(() => {
      const el = document.querySelector(`[data-tour="${step}"]`);
      if (el) {
        const prev = document.body.style.overflow;
        document.body.style.overflow = "";
        el.scrollIntoView({ block: "center", inline: "nearest" });
        document.body.style.overflow = prev || "hidden";
        window.clearInterval(id);
      } else if (++tries > 25) window.clearInterval(id);
    }, 80);
    return () => window.clearInterval(id);
  }, [visible, step, location]);

  useEffect(() => {
    if (!visible || !step) return;
    let frame = 0;
    const tick = () => {
      const el = document.querySelector(`[data-tour="${step}"]`);
      if (el) {
        const next = el.getBoundingClientRect();
        setRect((prev) => {
          if (
            prev &&
            Math.abs(prev.top - next.top) < 0.5 &&
            Math.abs(prev.left - next.left) < 0.5 &&
            Math.abs(prev.width - next.width) < 0.5 &&
            Math.abs(prev.height - next.height) < 0.5
          ) return prev;
          return next;
        });
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [visible, step]);

  useLayoutEffect(() => {
    if (tipRef.current) setTipH(tipRef.current.offsetHeight);
  });

  useEffect(() => {
    if (!visible) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [visible]);

  if (!visible || !step || !rect || rect.width < 2) return null;

  const hole = 8;
  const top = Math.max(0, rect.top - hole);
  const left = Math.max(0, rect.left - hole);
  const right = Math.min(window.innerWidth, rect.right + hole);
  const bottom = Math.min(window.innerHeight, rect.bottom + hole);
  const wide = step === "link";
  const tipW = Math.min(wide ? 358 : 280, window.innerWidth - 32);
  const targetMid = rect.left + rect.width / 2;
  let tipLeft = wide || rect.width > tipW ? 16 : targetMid - tipW / 2;
  tipLeft = Math.max(16, Math.min(tipLeft, window.innerWidth - 16 - tipW));
  const arrow = Math.max(18, Math.min(targetMid - tipLeft - 6, tipW - 30));
  const tipTop = Math.max(8, rect.top - 28 - tipH);

  const text = step === "settings"
    ? pick(lang, "Sahifangizni ko‘rish uchun bosing", "Нажмите, чтобы открыть свою страницу")
    : step === "mypage"
      ? pick(lang, "Sahifangiz va linkni ko‘rish uchun bosing", "Нажмите, чтобы увидеть страницу и ссылку")
      : step === "qr"
        ? pick(lang, "Bu yerda mijozlarga beriladigan bron sahifangiz linki turadi", "Здесь ссылка страницы, куда клиенты записываются")
        : pick(lang, "Bu link orqali mijozlaringiz sahifangizni ko‘radi va bron qiladi", "По этой ссылке клиенты видят вашу страницу и записываются");
  const count = step === "settings" ? "1/3" : step === "mypage" ? "2/3" : "3/3";

  function leave() {
    skipPageTour();
    if (location !== "/dashboard") navigate("/dashboard");
  }

  function done() {
    finishPageTour();
    navigate("/dashboard");
  }

  const shade = "fixed z-[70] bg-black/75";

  return (
    <>
      <div className={shade} style={{ top: 0, left: 0, right: 0, height: top }} />
      <div className={shade} style={{ top, left: 0, width: left, height: bottom - top }} />
      <div className={shade} style={{ top, left: right, right: 0, height: bottom - top }} />
      <div className={shade} style={{ top: bottom, left: 0, right: 0, bottom: 0 }} />
      <div
        className="pointer-events-none fixed z-[71] rounded-2xl"
        style={{
          top: rect.top - 4,
          left: rect.left - 4,
          width: rect.width + 8,
          height: rect.height + 8,
          boxShadow: "0 0 0 2px #F0B428, 0 0 16px rgba(240,180,40,0.85)",
        }}
      />
      <div
        ref={tipRef}
        className="fixed z-[80] rounded-xl border border-[#27272A] bg-[#18181B] px-3.5 pb-3.5 pt-3 shadow-xl"
        style={{ top: tipTop, left: tipLeft, width: tipW, visibility: tipH ? "visible" : "hidden" }}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-zinc-400">{count}</span>
          <button
            type="button"
            onClick={leave}
            className="rounded-full border border-[#F0B428] bg-[#18181B] px-3 py-[7px] text-[13px] font-semibold leading-none text-white"
          >
            {pick(lang, "O‘tkazib yuborish", "Пропустить")}
          </button>
        </div>
        <p className="text-[15px] font-medium leading-snug text-white">{text}</p>
        {step === "link" && (
          <button
            type="button"
            onClick={done}
            className="mt-3 h-10 w-full rounded-xl bg-[#F0B428] text-[15px] font-extrabold text-black"
          >
            {pick(lang, "Tushunarli", "Понятно")}
          </button>
        )}
        <i
          className="absolute -bottom-1.5 h-3 w-3 rotate-45 border-b border-r border-[#27272A] bg-[#18181B]"
          style={{ left: arrow }}
        />
      </div>
    </>
  );
}
