// The step that runs now, on the last line while the agent works. It has the
// words of its own line, but only to read: nothing on it can be pressed.

import { useContext, useMemo } from "react";
import { browserToolActivity } from "../../../../browser/browser-tool-activity";
import { useComputerUseWaitText } from "../../../../agent-control/computer-use-state-store";
import { cn } from "@/renderer/shared/ui/cn";
import { useThoughtPreview, type LoaderLineLabelProps } from "../../../loader-line";
import { useLocalLinks } from "../../../local-links/context";
import { FileTag } from "../../../renderers/file-tag";
import { TOOL_DESCRIPTION_FIT, ToolName, ToolPreview } from "../../../renderers/tool-label";
import { useLocalCommandMeta } from "../../../renderers/use-local-command-meta";
import type { AgentToolMessage } from "../../../use-agent-session";
import type { LoaderLine } from "../../../working-group";
import { Brain } from "lucide-react";
import type { StepIs } from "./step-is";
import { StepRest } from "./step-line";
import { StepRefPill, useStepName } from "./step-pills";
import { namesTask, StepsKnownContext, taskNameOf } from "./step-known";
import { isPlanEvent, planTasks, planWords } from "./step-plan";
import { surfaceLine } from "./step-surface";
import { waitsFor } from "./step-views";
import { stepWords } from "./step-words";

type Subject = Extract<LoaderLine, { kind: "tool" | "thinking" }>;

export function StepNow({ subject, chatId, source }: LoaderLineLabelProps & { subject: Subject }) {
  const streaming = subject.kind === "thinking" && subject.streaming;
  const thought = useThoughtPreview(subject.kind === "thinking" ? subject.event : undefined, streaming, streaming ? source : undefined);
  return subject.kind === "thinking" ? <Words is={{ Icon: Brain, name: "Thinking", state: "works", ...(thought && { what: thought }) }} chatId={chatId} /> : <ToolNow tool={subject.event} chatId={chatId} />;
}

function ToolNow({ tool, chatId }: { tool: AgentToolMessage; chatId: string | null }) {
  const links = useLocalLinks(), known = useContext(StepsKnownContext), scheme = links.enabled ? links.scheme : null;
  const turn = useComputerUseWaitText(chatId ?? undefined);
  const is = useMemo((): StepIs => {
    if (isPlanEvent(tool)) return planWords([tool], planTasks([tool], known.plan));
    const activity = browserToolActivity(tool);
    if (activity) return surfaceLine({ surface: activity.surface ?? "browser", events: [tool], actions: [activity], live: true }, activity.surface === "computer" ? turn : undefined);
    const words = stepWords(tool, { now: true, scheme, ...(namesTask(tool) && { taskName: (id) => taskNameOf(known.started, id) }) });
    // What a call brings is said when it's known that it went out.
    return words.connection ? { ...words, what: undefined } : words;
  }, [tool, known, scheme, turn]);
  const waits = waitsFor(useLocalCommandMeta(tool, chatId)?.trailing);
  return <Words is={waits ? { ...is, waits } : is} chatId={chatId} />;
}

function Words({ is, chatId }: { is: StepIs; chatId: string | null }) {
  const name = useStepName(is.name, is.computer), pills = [...(is.files ?? []).map((path) => ({ path, kind: "file" as const })), ...(is.folder ? [{ path: is.folder, kind: "folder" as const }] : [])];
  return <>
    <ToolName label={name} capped={!!is.what || pills.length > 0 || !!is.refs?.length} className={cn("text-fg1", is.refs?.length && "shrink-0")} />
    {pills.map(({ path, kind }) => <FileTag key={path} name={path} kind={kind} tabIndex={-1} aria-hidden="true" className={cn(TOOL_DESCRIPTION_FIT, "pointer-events-none")} />)}
    {is.refs?.map((about, index) => <StepRefPill key={index} about={about} chatId={chatId} still />)}
    {is.what && <ToolPreview>{is.what}</ToolPreview>}
    <StepRest is={is} />
  </>;
}
