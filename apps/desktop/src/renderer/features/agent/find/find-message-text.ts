// The searchable words of each message, by the same renderer and the same
// helpers that draw it, so a closed step is found without opening it.

import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { modelRejectionDisplayText } from "@zeros/protocol/model-rejection";

import { isPrAutoAction } from "../auto-action";
import { parseReply, previewText } from "../chat-selection";
import { renderMarkdownSegments, renderMarkdown } from "../markdown";
import { skillFileName } from "../mentions";
import { fallbackDisplayText, fallbackProse } from "../model-fallback";
import { isTransientConnectionNotice } from "../transcript-notices";
import type { AgentMessage, AgentTextMessage, AgentToolMessage } from "../use-agent-session";
import { wakeupDisplayText } from "../wakeup-notice";
import { readQuestionStamp } from "../sessions-store";
import { asObject, readClaudeTask, text as firstText } from "../renderers/claude-task-list";
import { BackgroundTaskRecord } from "../renderers/background-task-record";
import { splitCommandOutput } from "../renderers/command-output";
import { CompactionRecordCard, compactionHtml, readCompaction } from "../renderers/compaction-card";
import { metaForEvent, isImagePath, type EventMeta } from "../renderers/event-meta";
import { EventRowRenderer, readSafetyReview, shownAsMcpToast } from "../renderers/event-row-renderer";
import { ModelSwitchRecordCard } from "../renderers/model-switch-card";
import { nativeAgentWait } from "../renderers/native-tool-presentation";
import { readPlan } from "../renderers/plan-body";
import { parseQuestions, QuestionRecordCard } from "../renderers/question-card";
import { asDisplayString } from "../renderers/raw-output";
import { parseReadBody } from "../renderers/read-lines";
import { readLabel, readLineCount, readToolText } from "../renderers/read-output";
import { resolveRenderer } from "../renderers/registry";
import { cursorSearchOutput } from "../renderers/search-output";
import { agentReportText } from "../renderers/subagent";
import { isAcpTaskList, isClaudeTodoList, taskLabel, TaskToolRecord } from "../renderers/task-tool-record";
import { TextMessage } from "../renderers/text-message";
import { commandReadActions } from "../renderers/tool-command";
import {
  capturedOutputText,
  cleanCommandOutput,
  operationText,
  readPathOf,
  structuredResultText,
  toolContentTexts,
} from "../renderers/tool-detail-text";
import {
  EditCard,
  editFallbackText,
  editMarkdownDocuments,
  editPatch,
  editRowLabel,
  editRowPath,
  extractDiffSources,
  type DiffSource,
} from "../renderers/tool-edit";
import { ExitPlanModeCard, planRowLabel } from "../renderers/tool-exit-plan-mode";
import { toolRowTone } from "../renderers/tool-failure";
import { SubagentCard, subagentHeader } from "../renderers/tool-subagent";
import { safeStringify, UnknownMessage } from "../renderers/unknown-message";
import { collectFindText, FIND_BREAK, findPartKey, FindSource, joinFindText } from "./find-text";

/** One row of a message: what it always shows, and what it opens. */
export interface FindPart {
  key: string;
  head: FindSource;
  body?: FindSource;
}

const plain = (...parts: (string | null | undefined | false)[]) => new FindSource(joinFindText(parts));

function htmlText(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  return collectFindText(template.content).text;
}

/** An answer, whose line breaks and code blocks the chat draws itself. */
const answer = (text: string) => new FindSource(text, () => joinFindText(
  renderMarkdownSegments(text, { breaks: true, formulas: true }).map((segment) => segment.type === "code" ? segment.code : htmlText(segment.html)),
));
const markdown = (text: string) => new FindSource(text, () => htmlText(renderMarkdown(text)));

/** The changed and unchanged lines of a patch, as its view draws them. */
export function patchText(patch: string): string {
  const lines: string[] = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (/^(?:diff --git |--- a\/|--- \/dev\/null)/.test(line)) inHunk = false;
    else if (inHunk && !line.startsWith("\\")) lines.push(line.slice(1));
  }
  return joinFindText(lines);
}

function sentText(message: AgentTextMessage): FindSource {
  const segments = message.segments ?? [];
  const only = segments.length === 1 && segments[0].type === "text" ? segments[0].text : null;
  const reply = segments.length === 0 ? parseReply(message.text) : only !== null ? parseReply(only.trimEnd()) : null;
  if (reply) return plain(previewText(reply.quote), reply.reply);
  if (segments.length === 0) return plain(...(message.attachments ?? []).map(({ name }) => name), message.text.trimEnd());
  return new FindSource(segments.map((segment) =>
    segment.type === "text" ? segment.text
      : segment.type === "mention" ? (segment.kind === "file" && skillFileName(segment.path)) || segment.label
      : `${FIND_BREAK}${segment.name}${FIND_BREAK}`,
  ).join(""));
}

function textSource(message: AgentTextMessage): FindSource | null {
  if (message.resumeBoundary || message.retracted || message.localNote) return null;
  if (message.moderation && message.moderation.mode !== "show") return null;
  if (message.wakeupNotice) return plain(wakeupDisplayText(message.wakeupNotice));
  if (message.modelFallback) return plain(fallbackDisplayText(message.modelFallback));
  if (message.role === "user") return sentText(message);
  return message.role === "agent" ? answer(message.text) : plain(message.text);
}

/** What `ToolText` (event-row-renderer.tsx) draws for a result. */
function resultText(tool: AgentToolMessage, raw: string): string {
  if (tool.toolKind !== "execute") return raw;
  return joinFindText(splitCommandOutput(cleanCommandOutput(raw)).map((part) =>
    part.kind === "diff" ? joinFindText([part.path, patchText(part.patch)]) : part.text));
}

function outputText(tool: AgentToolMessage): string | null {
  if (tool.toolKind === "search") {
    const found = cursorSearchOutput(tool.rawOutput);
    if (found !== null) return found;
  }
  if (tool.toolKind === "read" && tool.status !== "failed" && !isImagePath(readPathOf(tool))) {
    const read = readToolText(tool);
    if (read) return parseReadBody(read, tool.rawInput).code;
  }
  const texts = toolContentTexts(tool);
  if (texts.length > 0) return resultText(tool, texts.join("\n"));
  const captured = structuredResultText(tool) ? null : capturedOutputText(tool);
  return captured && resultText(tool, captured);
}

function resourceTexts(tool: AgentToolMessage): (string | undefined)[] {
  const inline = (tool.content ?? []).flatMap((block) =>
    block.type === "content" && block.content.type === "resource_link" ? [block.content] : []);
  return [...inline, ...(tool.resourceLinks ?? [])].flatMap((link) => [link.title ?? link.name, link.description]);
}

/** A safety review of an action, or null when the tool has none. */
export function reviewText(tool: AgentToolMessage): string | null {
  const review = readSafetyReview(tool);
  return review && joinFindText([
    `Status: ${review.retried ? "Retried" : review.status}`,
    review.actionType && `Action: ${review.actionType}`,
    review.riskLevel && `Risk: ${review.riskLevel}`,
    review.rationale,
  ]);
}

/** An opened tool row: the operation, then its result. */
function toolDetail(tool: AgentToolMessage): FindSource {
  const text = () => {
    const review = reviewText(tool);
    if (review !== null) return review;
    const wait = nativeAgentWait(tool);
    if (wait) return wait.result ?? "";
    const operation = operationText(tool);
    return joinFindText([
      operation && (tool.toolKind === "execute" ? `$ ${asDisplayString(operation)}` : operation),
      ...resourceTexts(tool),
      outputText(tool),
      structuredResultText(tool),
    ]);
  };
  return new FindSource(text());
}

const baseName = (path: string) => path.replace(/\/+$/, "").split("/").at(-1);

function toolHead(tool: AgentToolMessage, meta: EventMeta): FindSource {
  const label = toolRowTone(tool, meta) === "fail" ? "Error" : meta.label;
  return plain(label, meta.targetFile && meta.target && baseName(meta.filePath ?? meta.target), meta.link?.text);
}

function rowParts(message: AgentMessage): FindPart[] {
  if (message.kind === "tool") {
    const reads = commandReadActions(message);
    // One command that read several files: a row each, all with its one result.
    if (reads.length > 1) {
      const label = readLabel(readLineCount(message), true);
      return reads.map((read, index) => ({
        key: findPartKey(message.id, index),
        head: plain(message.status === "failed" ? "Error" : label, baseName(read.path)),
        ...(index === 0 ? { body: toolDetail(message) } : {}),
      }));
    }
    const meta = metaForEvent(message);
    return [{ key: message.id, head: toolHead(message, meta), ...(meta.expandable ? { body: toolDetail(message) } : {}) }];
  }
  if (message.kind === "text") {
    return [{ key: message.id, head: plain(metaForEvent(message).label), body: plain(...message.text.split(/\n(?:[ \t]*\n)+/)) }];
  }
  if (message.kind !== "error_notice" || shownAsMcpToast(message)) return [];
  const notice = modelRejectionDisplayText(message.message ?? "");
  return isTransientConnectionNotice(message)
    ? [{ key: message.id, head: plain(metaForEvent(message).label), body: plain(notice) }]
    : [{ key: message.id, head: plain(sanitizeProviderDisplayText(notice)) }];
}

function editBody(tool: AgentToolMessage, source: DiffSource | null, batch: boolean): FindSource {
  const settled = tool.status === "completed";
  const path = editRowPath(tool, source);
  const words = joinFindText([
    path && `${path}${source?.previousPath ? ` (from ${source.previousPath})` : ""}`,
    (!source || tool.status === "failed") && editFallbackText(tool),
  ]);
  const documents = settled && source ? editMarkdownDocuments(tool, batch ? source.path : null).map(({ label }) => label) : [];
  if (!source || source.missingDiff) return plain(words, ...documents);
  return new FindSource(
    joinFindText([words, source.patch ?? source.before, source.patch ? null : source.after, ...documents]),
    () => joinFindText([words, patchText(editPatch(source)), ...documents]),
  );
}

function editParts(tool: AgentToolMessage, baseline?: string): FindPart[] {
  const sources = extractDiffSources(tool, baseline);
  const batch = sources.length > 1;
  return (batch ? sources : [sources[0] ?? null]).map((source, index) => {
    const path = editRowPath(tool, source);
    return {
      key: batch ? findPartKey(tool.id, index) : tool.id,
      head: plain(tool.status === "failed" ? "Error" : editRowLabel(tool, source, batch), path && baseName(path)),
      body: editBody(tool, source, batch),
    };
  });
}

function taskParts(tool: AgentToolMessage): FindPart {
  if (isAcpTaskList(tool) || isClaudeTodoList(tool)) {
    const todos = (asObject(tool.rawInput).todos as unknown[]).map((todo) => firstText(asObject(todo).content));
    return { key: tool.id, head: plain("Plan updated"), body: plain(...todos) };
  }
  const { status, subject, description, taskId } = readClaudeTask(tool);
  return { key: tool.id, head: plain(taskLabel(tool, status)), body: plain(subject, description, status, taskId) };
}

function questionBody(tool: AgentToolMessage): FindSource {
  const stamp = readQuestionStamp(tool.rawOutput);
  const questions = parseQuestions(tool.rawInput);
  const words = stamp?.outcome === "answered"
    ? stamp.answers?.length ? stamp.answers.flatMap(({ prompt, value }) => [prompt, value]) : questions.map(({ question }) => question)
    : questions.flatMap(({ question, options }) => [
        question,
        ...options.map(({ label, description }) => description ? `${label} — ${description}` : label),
      ]);
  return new FindSource(joinFindText(words), () => joinFindText(words.map((word) => word && htmlText(renderMarkdown(word)))));
}

function compactionPart(tool: AgentToolMessage): FindPart {
  const { label, facts, note, summary } = readCompaction(tool);
  const words = [...facts.map(({ name, value }) => `${name}: ${value}`), note, summary?.label];
  const blocks = summary?.blocks ?? [];
  return {
    key: tool.id,
    head: plain(label),
    body: words.some(Boolean)
      ? new FindSource(joinFindText([...words, ...blocks]), () => joinFindText([...words, ...blocks.map((block) => htmlText(compactionHtml(block)))]))
      : toolDetail(tool),
  };
}

/** The rows a message draws. `baseline`: see computeEditBaselines. A sub-agent
 * only answers for itself; its own messages are rows of their own. */
export function messageFindParts(message: AgentMessage, baseline?: string): FindPart[] {
  const { Component } = resolveRenderer(message);
  const is = (renderer: unknown) => (Component as unknown) === renderer;
  if (message.kind === "text" && is(TextMessage)) {
    // A pull request action, and under it the draft that went along.
    if (message.role === "user" && message.segments?.length && isPrAutoAction(message.autoAction)) return [
      { key: message.id, head: sentText({ ...message, attachments: undefined, segments: undefined }) },
      { key: findPartKey(message.id, "draft"), head: sentText({ ...message, text: "" }) },
    ];
    const head = textSource(message);
    return head ? [{ key: message.id, head }] : [];
  }
  if (message.kind === "tool") {
    if (is(SubagentCard)) return subagentParts(message);
    if (is(EditCard)) return editParts(message, baseline);
    if (is(TaskToolRecord)) return [taskParts(message)];
    if (is(CompactionRecordCard)) return [compactionPart(message)];
    if (is(QuestionRecordCard)) return [{ key: message.id, head: plain("User input"), body: questionBody(message) }];
    if (is(ExitPlanModeCard)) return [{ key: message.id, head: plain(planRowLabel(message)), body: markdown(readPlan(message.rawInput) ?? "") }];
    if (is(BackgroundTaskRecord)) {
      const input = asObject(message.rawInput), output = asObject(message.rawOutput);
      return [{ key: message.id, head: plain("Background Task"), body: plain(
        firstText(input.name, input.description, input.command, input.prompt), firstText(input.command), firstText(input.taskId),
        firstText(output.status), firstText(output.summary), firstText(output.error), firstText(output.outputFile),
      ) }];
    }
    if (is(ModelSwitchRecordCard)) {
      const prose = fallbackProse(message);
      return prose ? messageFindParts(prose) : [];
    }
  }
  if (is(UnknownMessage)) {
    const payload = message.kind === "unknown" && "rawPayload" in message ? message.rawPayload : message;
    return [{ key: message.id, head: plain("Tool"), body: plain(safeStringify(payload)) }];
  }
  return is(EventRowRenderer) ? rowParts(message) : [];
}

function subagentParts(tool: AgentToolMessage): FindPart[] {
  const { label, effortText, headerText, prompt } = subagentHeader(tool);
  const report = agentReportText(tool);
  return [
    { key: tool.id, head: plain(effortText ? `${label} ${effortText}` : label, headerText) },
    ...(prompt ? [{ key: findPartKey(tool.id, "prompt"), head: markdown(prompt) }] : []),
    ...(report ? [{ key: findPartKey(tool.id, "result"), head: markdown(report) }] : []),
  ];
}
