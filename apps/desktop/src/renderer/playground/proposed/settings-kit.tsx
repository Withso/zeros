// Proposed Settings building blocks from the Zeros visual language draft.
// Prototype only: composed from real primitives and tokens, kept outside the
// production tree so a direction can be judged before any primitive changes.
import * as React from "react";
import { ArrowLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { cn } from "@/renderer/shared/ui/cn";

export type NavItem = { id: string; label: string; icon: LucideIcon };
export type NavGroup = { label?: string; items: NavItem[]; quiet?: boolean };

/** Page tiers from the draft: 18/24 semibold page title, 14/20 semibold section. */
export const PAGE_TITLE = "text-fg1 m-0 text-lg leading-6 font-semibold";
export const SECTION_TITLE = "text-fg1 m-0 text-sm leading-5 font-semibold";
export const ROW_LABEL = "text-fg1 text-xs leading-4.5 font-medium";
export const ROW_HINT = "text-fg3 truncate text-3xxs leading-4";

const GroundContext = React.createContext<"bg1" | "bg1-raised">("bg1");

export function SettingsShell({ groups, active, ground = "bg1", children }: {
  groups: NavGroup[];
  active: string;
  ground?: "bg1" | "bg1-raised";
  children: React.ReactNode;
}) {
  return (
    <div className="text-fg2 flex size-full overflow-hidden font-sans text-sm">
      <nav className="bg-nav-bg flex w-60 shrink-0 flex-col gap-4 overflow-y-auto px-2 pt-10 pb-3 [scrollbar-width:none]" aria-label="Settings">
        <div className="text-fg2 flex h-7 items-center gap-1.5 px-2 text-xs">
          <ArrowLeft className="size-3.5" strokeWidth={1.5} />
          Back to app
        </div>
        {groups.map((group, index) => (
          <div key={group.label ?? index} className="flex flex-col">
            {group.label && <div className="text-fg3 flex h-7 items-center px-2 text-3xxs">{group.label}</div>}
            {group.items.map((item) => {
              const Icon = item.icon;
              const selected = item.id === active;
              return (
                <div key={item.id} className={cn(
                  "flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs",
                  selected ? "bg-selected-bg text-fg1" : group.quiet ? "text-fg3" : "text-fg2",
                )}>
                  <Icon className={cn("size-3.5", selected ? "text-fg1" : "text-fg3")} strokeWidth={1.5} />
                  {item.label}
                </div>
              );
            })}
          </div>
        ))}
      </nav>
      <main className={cn("min-w-0 flex-1 overflow-hidden", ground === "bg1" ? "bg-bg1" : "bg-bg1-raised")}>
        <GroundContext.Provider value={ground}>
          <div className="mx-auto flex w-full max-w-160 flex-col gap-6 px-6 pt-10 pb-10">{children}</div>
        </GroundContext.Provider>
      </main>
    </div>
  );
}

export function PageHeader({ title, back, scope, description }: {
  title: string;
  back?: string;
  scope?: React.ReactNode;
  description?: string;
}) {
  return (
    <header className="flex flex-col gap-1">
      {back && (
        <div className="text-fg3 flex h-5 items-center gap-1 text-3xxs">
          <ArrowLeft className="size-3" strokeWidth={1.5} />{back}
        </div>
      )}
      <div className="flex min-h-7 items-center justify-between gap-4">
        <h1 className={PAGE_TITLE}>{title}</h1>
        {scope}
      </div>
      {description && <p className="text-fg3 m-0 text-xs leading-4.5">{description}</p>}
    </header>
  );
}

export function Section({ title, aside, children, gap = "default" }: {
  title?: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
  gap?: "default" | "tight";
}) {
  const raisedGround = React.useContext(GroundContext) === "bg1-raised";
  return (
    <section className={cn("flex flex-col gap-2", gap === "default" && "mt-2")}>
      {(title || aside) && (
        <div className="flex h-6 items-center justify-between px-0.5">
          {title && <h2 className={SECTION_TITLE}>{title}</h2>}
          {aside}
        </div>
      )}
      <div className={cn(raisedGround ? "bg-bg1" : "bg-bg1-raised", "border-border1 flex flex-col divide-y divide-border1 overflow-hidden rounded-xl border")}>
        {children}
      </div>
    </section>
  );
}

/** Row density for the 44 vs 32 decision board. */
export const DensityContext = React.createContext<"comfortable" | "compact">("comfortable");

export function Row({ label, hint, origin, control, dim, chevron, hintWraps }: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  origin?: string;
  control?: React.ReactNode;
  dim?: boolean;
  chevron?: boolean;
  /** Shows today's two-line hint wrapping, for comparison boards. */
  hintWraps?: boolean;
}) {
  const compact = React.useContext(DensityContext) === "compact";
  return (
    <div className={cn("flex items-center gap-4 px-3", compact ? "min-h-8 py-1" : "min-h-11 py-2", dim && "opacity-50")}>
      <div className={cn("flex min-w-0 flex-1", compact ? "items-baseline gap-2" : "flex-col gap-0.5")}>
        <span className={cn(ROW_LABEL, "shrink-0")}>{label}</span>
        {hint && <span className={hintWraps ? "text-fg3 text-3xxs leading-4" : ROW_HINT}>{hint}</span>}
      </div>
      {(control || origin) && (
        <div className="flex shrink-0 items-center gap-2">
          {origin && <span className="text-fg3 text-3xxs">{origin}</span>}
          {control}
        </div>
      )}
      {chevron && <ChevronRight className="text-fg3 size-3.5 shrink-0" strokeWidth={1.5} />}
    </div>
  );
}

/** A value shown as text, opening a picker (static in the prototype). */
export function ValueButton({ children, icon }: { children: React.ReactNode; icon?: React.ReactNode }) {
  return (
    <span className="border-border3 text-fg1 inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs">
      {icon}
      {children}
      <ChevronRight className="text-fg3 size-3 rotate-90" strokeWidth={1.5} />
    </span>
  );
}

export function TextAction({ children, tone = "default" }: { children: React.ReactNode; tone?: "default" | "red" | "accent" }) {
  return (
    <span className={cn("text-xs font-medium", tone === "red" ? "text-red-text" : tone === "accent" ? "text-accent-text" : "text-fg2")}>
      {children}
    </span>
  );
}

export function StatusDot({ tone }: { tone: "green" | "yellow" | "red" | "idle" }) {
  return (
    <span className={cn("inline-block size-1.5 shrink-0 rounded-full",
      tone === "green" ? "bg-green-solid" : tone === "yellow" ? "bg-yellow-solid" : tone === "red" ? "bg-red-solid" : "bg-fg3")} />
  );
}
