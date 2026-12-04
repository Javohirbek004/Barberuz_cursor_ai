import { useEffect, useState } from "react";
import { Switch, Route, Router as WouterRouter, Redirect } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LanguageProvider } from "@/i18n/LanguageContext";
import NotFound from "@/pages/not-found";

// Pages
import Login from "@/pages/Login";
import Register from "@/pages/Register";
import TelegramVerify from "@/pages/TelegramVerify";
import Dashboard from "@/pages/Dashboard";
import Calendar from "@/pages/Calendar";
import Clients from "@/pages/Clients";
import ClientDetail from "@/pages/ClientDetail";
import Settings from "@/pages/Settings";
import ProfileSettings from "@/pages/settings/ProfileSettings";
import NotificationSettings from "@/pages/settings/NotificationSettings";
import AnalyticsPage from "@/pages/settings/Analytics";
import AnalyticsBarberDetail from "@/pages/settings/AnalyticsBarberDetail";
import SecuritySettings from "@/pages/settings/Security";
import PersonalPage from "@/pages/settings/PersonalPage";
import FeedbackPage from "@/pages/settings/FeedbackPage";
import GeneralSettings from "@/pages/settings/GeneralSettings";
import LanguageSettings from "@/pages/settings/LanguageSettings";
import BarberSetup from "@/pages/BarberSetup";
import BarberPublicPage from "@/pages/BarberPublicPage";
import BarberByIdPage from "@/pages/BarberByIdPage";
import Onboarding from "@/pages/Onboarding";
import { accountStartPath } from "@/lib/onboarding";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

/** Smart root redirect — the server, not an old phone mark, picks the first screen. */
function RootRedirect() {
  const params = new URLSearchParams(window.location.search);
  const entry = params.get("entry");
  const [target, setTarget] = useState<string | null>(entry ? "entry" : null);
  useEffect(() => {
    if (entry) return;
    let live = true;
    accountStartPath().then((path) => { if (live) setTarget(path); });
    return () => { live = false; };
  }, [entry]);
  if (entry) {
    const bot = params.get("bot") === "ulandi" ? "&bot=ulandi" : "";
    const gate = params.get("gate") === "1" ? "&gate=1" : "";
    return <Redirect to={`/dashboard?entry=${encodeURIComponent(entry)}${bot}${gate}`} />;
  }
  if (!target) return null;
  return <Redirect to={target} />;
}

function AppRoutes() {
  return (
    <Switch>
      <Route path="/login" component={Login} />
      <Route path="/register" component={Register} />
      <Route path="/verify-telegram" component={TelegramVerify} />
      <Route path="/onboarding" component={Onboarding} />

      {/* Root: go to dashboard if logged in, otherwise registration */}
      <Route path="/" component={RootRedirect} />

      <Route path="/dashboard" component={Dashboard} />
      <Route path="/calendar" component={Calendar} />
      <Route path="/clients" component={Clients} />
      <Route path="/client/:id" component={ClientDetail} />

      <Route path="/settings" component={Settings} />
      <Route path="/settings/profile" component={ProfileSettings} />
      <Route path="/settings/page" component={PersonalPage} />
      <Route path="/settings/notifications" component={NotificationSettings} />
      <Route path="/settings/analytics" component={AnalyticsPage} />
      <Route path="/settings/analytics/barber/:barberId" component={AnalyticsBarberDetail} />
      <Route path="/settings/security" component={SecuritySettings} />
      <Route path="/settings/feedback" component={FeedbackPage} />
      <Route path="/settings/general" component={GeneralSettings} />
      <Route path="/settings/language" component={LanguageSettings} />
      <Route path="/settings/theme">{() => <Redirect to="/settings/general" />}</Route>
      <Route path="/barber-setup/:token" component={BarberSetup} />

      {/* Permanent ID-based public barber page */}
      <Route path="/b/:id" component={BarberByIdPage} />

      {/* Public barber booking page — must be last before NotFound */}
      <Route path="/:slug" component={BarberPublicPage} />

      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <TooltipProvider>
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
            <AppRoutes />
          </WouterRouter>
          <Toaster />
        </TooltipProvider>
      </LanguageProvider>
    </QueryClientProvider>
  );
}

export default App;
