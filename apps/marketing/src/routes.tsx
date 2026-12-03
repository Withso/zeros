import { lazy, Suspense, useSyncExternalStore } from "react";
import { HomePage } from "./pages/HomePage";

// The homepage ships in the entry chunk; the other pages (the changelog pulls
// in the Markdown renderer) load on demand.
const ChangelogPage = lazy(() => import("./pages/ChangelogPage").then((m) => ({ default: m.ChangelogPage })));
const PrivacyPage = lazy(() => import("./pages/PrivacyPage").then((m) => ({ default: m.PrivacyPage })));
const TermsPage = lazy(() => import("./pages/TermsPage").then((m) => ({ default: m.TermsPage })));
const NotFoundPage = lazy(() => import("./pages/NotFoundPage").then((m) => ({ default: m.NotFoundPage })));
import {
  resolveMarketingPath,
  subscribeToMarketingHistory,
} from "./lib/marketing-route";

// KEEP IN SYNC: every non-"/" route added here must also be listed as an SPA
// fallback in public/_redirects AND in MARKETING_SPA_PATHS in
// apps/web/functions/_middleware.ts (and its SPA_REDIRECTS twin in
// apps/web/scripts/assemble-marketing.mjs) — otherwise deep links to it
// 404 on zeros.build.
const readPathname = () => window.location.pathname;

export function MarketingRouter() {
  const pathname = useSyncExternalStore(
    subscribeToMarketingHistory,
    readPathname,
    () => "/",
  );

  return <Suspense fallback={null}>{page(resolveMarketingPath(pathname))}</Suspense>;
}

function page(route: ReturnType<typeof resolveMarketingPath>) {
  switch (route) {
    case "home":
      return <HomePage />;
    case "changelog":
      return <ChangelogPage />;
    case "privacy":
      return <PrivacyPage />;
    case "terms":
      return <TermsPage />;
    default:
      return <NotFoundPage />;
  }
}
