// A Bot's private conversation: the owner's messages, the Bot's deliberate
// replies with their files, sessions and Git references, and one live line
// while a turn runs. Past portraits stay still; only the live line moves.

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { ArrowLeftRight, FileText, GitBranch, Lock, SquareTerminal } from "lucide-react";

import type { BotAgent, BotMessage, BotResult } from "../../platform/cloud-bots";
import { cn } from "../../shared/ui/cn";
import { ActivityScope } from "../../shared/ui/loading/activity-scope";
import { SweepText } from "../../shared/ui/loading/sweep-text";
import { Button } from "../../shared/ui/primitives/button";
import { PROMPT_SURFACE_RADIUS } from "../agent/composer-shell";
import { LocalLinkHtml } from "../agent/local-links/text";
import { renderMarkdown } from "../agent/markdown";
import { ToolName } from "../agent/renderers/tool-label";
import { TurnFailureCard } from "../agent/turn-failure-card";
import { BotAvatar, normalizeAvatar, type BotAvatarConfig, type LooseBotAvatar } from "./avatar";
import { modelName, threadEntries, turnFailure, turnOutcome } from "./bots-model";
import type { PendingSend } from "./bot-send";

export interface BotThreadProps {
  name: string;
  avatar: BotAvatarConfig | LooseBotAvatar;
  messages: readonly BotMessage[];
  /** The owner's message still on its way, shown as a bubble at once. */
  pending: PendingSend | null;
  live: { phase: "waking" | "working"; label: string } | null;
  /** Shown before anything ran. */
  emptyHint?: string;
  onOpenFile: (message: BotMessage) => void;
  onOpenResult: ((result: BotResult) => void) | undefined;
  /** Results whose open is in flight. */
  opening: ReadonlySet<string>;
  /** Files the service refused to open for lack of access. */
  denied: ReadonlySet<string>;
  /** The Bot's own agent, for a message that doesn't name the one it went to. */
  agent?: BotAgent;
  /** The turn whose card offers Retry. */
  retry?: { messageId: string; onRetry: () => Promise<void> | void } | null;
  /** The turn whose card offers Sign in, when its login was refused. */
  signIn?: { messageId: string; onSignIn: (agent: string) => void } | null;
  /** Retry had the keyboard and is gone. */
  onRetried?: () => void;
}

export function BotThread(props: BotThreadProps) {
  const { messages, pending, live } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const entries = useMemo(() => threadEntries(messages), [messages]);
  const showPending = pending && pending.state !== "blocked";

  // Stay at the newest message unless the owner scrolled up to read, also
  // when a card, a line or a longer draft below takes some of the height.
  const stay = useCallback(() => {
    const el = scrollRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, []);
  useLayoutEffect(stay, [stay, entries, showPending, live?.label]);
  useEffect(() => {
    if (!scrollRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(stay);
    observer.observe(scrollRef.current);
    return () => observer.disconnect();
  }, [stay]);

  const empty = entries.length === 0 && !showPending && !live;
  // The owner's messages take the Bot's colour (styles/semantic-tokens.css).
  const color = useMemo(() => normalizeAvatar(props.avatar).color, [props.avatar]);
  return (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-bot-thread=""
      data-bot-color=""
      style={{ "--bot-color": color } as CSSProperties}
    >
      <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-1 flex-col px-6 pb-4">
        {empty ? (
          props.emptyHint ? (
            <p className="text-fg3 m-auto text-xs leading-4.5" data-bot-empty-hint="">{props.emptyHint}</p>
          ) : null
        ) : (
          <div className="mt-auto flex flex-col gap-3 pt-6" role="log" aria-label={`Conversation with ${props.name}`}>
            {entries.map((entry) =>
              entry.kind === "stamp" ? (
                <p key={entry.key} className="text-fg3 m-0 mt-3 text-center text-3xxs leading-4">{entry.label}</p>
              ) : entry.kind === "switch" ? (
                <SwitchLine key={entry.key} name={modelName(undefined, entry.choice)} />
              ) : (
                <Fragment key={entry.key}>
                  {entry.message.role === "user" ? (
                    <UserBubble text={entry.message.text} outcome={turnOutcome(entry.message)} />
                  ) : (
                    <BotReply
                      message={entry.message}
                      name={props.name}
                      avatar={props.avatar}
                      portrait={entry.lastOfRun && !(live && entry.key === entries[entries.length - 1]?.key)}
                      onOpenFile={props.onOpenFile}
                      onOpenResult={props.onOpenResult}
                      opening={props.opening}
                      denied={props.denied}
                    />
                  )}
                  <TurnFailureRow
                    message={entry.message}
                    agent={props.agent}
                    onRetry={props.retry?.messageId === entry.message.id ? props.retry.onRetry : undefined}
                    onSignIn={props.signIn?.messageId === entry.message.id ? props.signIn.onSignIn : undefined}
                    onRetried={props.onRetried}
                  />
                </Fragment>
              ),
            )}
            {showPending && <UserBubble text={pending.text} pending={pending.state === "sending"} />}
            {live && <LiveLine name={props.name} avatar={props.avatar} live={live} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** The chat's own row for another model, in line with the Bot's answers. */
function SwitchLine({ name }: { name: string }) {
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-2 pl-8" data-bot-switched="">
      <ArrowLeftRight className="text-fg3 size-3 shrink-0" aria-hidden="true" />
      <ToolName label={`Switched to ${name}`} capped={false} className="text-fg1" />
    </div>
  );
}

/** A session's failure card, where the Bot's answers stand. */
function TurnFailureRow({ message, agent, onRetry, onSignIn, onRetried }: {
  message: BotMessage;
  agent: BotAgent | undefined;
  onRetry?: () => Promise<void> | void;
  onSignIn?: (agent: string) => void;
  onRetried?: () => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const failure = turnFailure(message, agent);
  if (!failure) return null;
  // A busy button can't keep the keyboard: it goes back to Retry, or on when that is gone.
  const retry = onRetry && (async () => {
    const held = row.current?.contains(document.activeElement);
    try {
      await onRetry();
    } finally {
      if (held) requestAnimationFrame(() => {
        if (!row.current || document.activeElement !== document.body) return;
        const button = [...row.current.querySelectorAll("button")].pop();
        if (button) button.focus();
        else onRetried?.();
      });
    }
  });
  return (
    <div ref={row} className="flex w-full min-w-0 flex-col items-start pl-8" data-bot-turn-failure={message.id}>
      <TurnFailureCard outlined failure={failure} onRetry={retry} onReconnect={onSignIn && ((provider) => onSignIn(provider!))} />
    </div>
  );
}

function UserBubble({ text, pending = false, outcome = null }: {
  text: string;
  pending?: boolean;
  outcome?: string | null;
}) {
  return (
    <div className="flex w-full min-w-0 flex-col items-end gap-1" data-bot-user-message="">
      <div
        aria-busy={pending || undefined}
        className={cn("bg-(--bot-message-bg) text-(--bot-message-fg) w-fit max-w-7/8 min-w-0 px-3 py-2 text-reading whitespace-pre-wrap select-text", PROMPT_SURFACE_RADIUS)}
      >
        {text}
      </div>
      {outcome && <TurnOutcome outcome={outcome} />}
    </div>
  );
}

function TurnOutcome({ outcome }: { outcome: string }) {
  return <span className="text-fg3 text-3xxs leading-4" data-bot-turn-outcome="">{outcome}</span>;
}

const BotReply = memo(function BotReply({
  message,
  name,
  avatar,
  portrait,
  onOpenFile,
  onOpenResult,
  opening,
  denied,
}: {
  message: BotMessage;
  name: string;
  avatar: BotAvatarConfig | LooseBotAvatar;
  portrait: boolean;
  onOpenFile: (message: BotMessage) => void;
  onOpenResult: ((result: BotResult) => void) | undefined;
  opening: ReadonlySet<string>;
  denied: ReadonlySet<string>;
}) {
  const html = useMemo(
    () => (message.text.trim() ? renderMarkdown(message.text, { breaks: true, images: false }) : ""),
    [message.text],
  );
  const outcome = turnOutcome(message);
  return (
    <div className="flex w-full min-w-0 items-end gap-2" data-bot-reply={message.id}>
      <span className="inline-flex size-6 shrink-0" aria-hidden="true">
        {portrait && <BotAvatar avatar={avatar} size={24} motion="still" />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        <span className="text-fg3 text-3xxs leading-4">{name}</span>
        {html && (
          // The attribute scopes the chat's paragraph, list and code rules.
          <div className={cn("bg-bg2 text-fg1 max-w-7/8 min-w-0 px-3 py-2", PROMPT_SURFACE_RADIUS)} data-zeros-root="">
            <LocalLinkHtml className="zeros-agent-md text-reading" html={html} />
          </div>
        )}
        {message.results?.map((result) => (
          <ResultCard key={`${result.kind}:${result.id}`} result={result} busy={opening.has(result.id)} onOpen={onOpenResult} />
        ))}
        {message.file && (denied.has(message.file.id) ? (
          <ReferenceCard
            icon={<Lock strokeWidth={1.5} />}
            title="File unavailable"
            detail="You don’t have access to where it’s stored."
            data={{ "data-bot-file-denied": "" }}
          />
        ) : (
          <ReferenceCard
            icon={<FileText strokeWidth={1.5} />}
            title={message.file.name}
            detail="Markdown"
            busy={opening.has(message.file.id)}
            onOpen={() => onOpenFile(message)}
            data={{ "data-bot-file": message.file.id }}
          />
        ))}
        {outcome && <TurnOutcome outcome={outcome} />}
      </div>
    </div>
  );
});

function ResultCard({ result, busy, onOpen }: { result: BotResult; busy: boolean; onOpen: BotThreadProps["onOpenResult"] }) {
  return (
    <ReferenceCard
      icon={result.kind === "git" ? <GitBranch strokeWidth={1.5} /> : <SquareTerminal strokeWidth={1.5} />}
      title={result.title}
      detail={result.repository}
      busy={busy}
      {...(onOpen ? { onOpen: () => onOpen(result) } : {})}
      data={{ [result.kind === "git" ? "data-bot-git" : "data-bot-session-ref"]: result.id }}
    />
  );
}

function ReferenceCard({ icon, title, detail, busy = false, onOpen, data }: {
  icon: ReactNode;
  title: string;
  detail: string;
  busy?: boolean;
  /** Absent when it can't be opened. */
  onOpen?: () => void;
  data: Record<string, string>;
}) {
  return (
    <div
      {...data}
      className="border-border1 bg-bg1-raised flex w-full max-w-md min-w-0 items-center gap-3 rounded-xl border px-3 py-2"
    >
      <span className="bg-bg2 text-fg2 inline-flex size-8 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4" aria-hidden="true">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-fg1 truncate text-xs leading-4.5 font-medium">{title}</span>
        {detail && <span className="text-fg3 truncate text-3xxs leading-4">{detail}</span>}
      </span>
      {onOpen && (
        <Button type="button" variant="ghost" loading={busy} onClick={onOpen} aria-label={`Open ${title}`}>
          Open
        </Button>
      )}
    </div>
  );
}

/** The one live line: the moving portrait and a short public status. */
function LiveLine({ name, avatar, live }: { name: string; avatar: BotAvatarConfig | LooseBotAvatar; live: { phase: "waking" | "working"; label: string } }) {
  return (
    <div className="flex min-h-8 items-center gap-2" data-bot-activity={live.phase}>
      <BotAvatar avatar={avatar} size={24} motion={live.phase} />
      <ActivityScope.Provider value={true}>
        <SweepText role="status" aria-label={`${name}: ${live.label}`} className="zeros-working-shimmer text-xs leading-4.5" data-bot-activity-label="">
          {live.label}
        </SweepText>
      </ActivityScope.Provider>
    </div>
  );
}
