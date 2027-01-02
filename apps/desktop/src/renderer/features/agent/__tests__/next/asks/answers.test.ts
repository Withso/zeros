import { describe, expect, it } from "vitest";
import type { RequestPermissionRequest } from "../../../../../platform/bridge/agent-events";
import { answerFor, answerHint, permissionAnswers, placeCommandAnswers, type Answers, type Press } from "../../../next/asks/answers";

const option = (optionId: string, kind: string, name = optionId) => ({ optionId, name, kind });
const request = (options: object[], more: object = {}) => permissionAnswers({ sessionId: "s", toolCall: { toolCallId: "t", title: "Bash", kind: "other", rawInput: { command: "pnpm test" } }, options, ...more } as unknown as RequestPermissionRequest);
const CLAUDE = [option("once", "allow_once"), option("chat", "allow_always"), option("project", "allow_always_project", "Allow for this project"), option("no", "reject_once")];
const hints = (answers: Answers, written = false, sends: "enter" | "mod-enter" = "enter") => answers.rows.map(row => [row.name, answerHint(answers, row, { written, sends })]);
const press = (key: string, more: Partial<Press> = {}): Press => ({ key, meta: false, shift: false, alt: false, ...more });
/** Every key that could ever say something. */
const PRESSES = ["Enter", " ", "Backspace", "Delete", "y", "1"].flatMap(key => [false, true].flatMap(meta => [false, true].flatMap(shift => [false, true].map(alt => press(key, { meta, shift, alt })))));
const reached = (answers: Answers, sends: "enter" | "mod-enter" = "enter") => new Set(PRESSES.flatMap(each => answerFor(answers, each, sends)?.id ?? []));

describe("the answers of a permission", () => {
  it("keep the words, the order and the keys of the agent", () => {
    expect(hints(request(CLAUDE))).toEqual([["Yes", "↵"], ["Allow all commands in this chat", "⌘↵"], ["Allow for this project", "⇧⌘↵"], ["No", "⌫"]]);
    expect(hints(request([option("a", "allow_once", "Allow once"), option("b", "allow_always", "Don't ask again"), option("c", "allow_always", "Allow a.example"), option("d", "reject_always", "Cancel"), option("e", "reject_once", "Decline")], { useOptionNames: true })))
      .toEqual([["Allow once", "↵"], ["Don’t ask again", "⌘↵"], ["Allow a.example", null], ["Cancel", "⌫"], ["Decline", null]]);
  });

  it("give each key the answer it stands at", () => {
    const answers = request(CLAUDE), by = (key: string, more?: Partial<Press>) => answerFor(answers, press(key, more), "enter")?.id;
    expect([by("Enter"), by("Enter", { meta: true }), by("Enter", { meta: true, shift: true }), by("Backspace"), by("Delete")]).toEqual(["once", "chat", "project", "no", "no"]);
    expect([by(" "), by("y"), by("Enter", { shift: true }), by("Enter", { alt: true }), by("Backspace", { meta: true, shift: true })]).toEqual(Array(5).fill(undefined));
  });

  it("start on No where a yes has to be said on purpose, and no key says yes", () => {
    const answers = request(CLAUDE, { requiresExplicitApproval: true, approveOnce: true });
    expect(hints(answers)).toEqual([["Approve once", null], ["No", "↵"]]);
    expect(reached(answers)).toEqual(new Set(["no"]));
    expect(["Backspace", "Delete"].map(key => answerFor(answers, press(key), "enter")?.id)).toEqual(["no", "no"]);
    expect(hints(request(CLAUDE, { requiresExplicitApproval: true, offersAlways: true })).map(([name]) => name)).toEqual(["Yes", "chat", "No"]);
  });

  it("choose nothing for paying, deleting and making public in the browser", () => {
    for (const category of ["payment", "destructive", "publishing"]) {
      const answers = request([option("once", "allow_once", "Allow once"), option("no", "reject_once", "Deny")], { useOptionNames: true, toolCall: { toolCallId: "t", title: "x", kind: "other", rawInput: { category, origin: "https://a.example" } } });
      expect(hints(answers)).toEqual([["Allow once", null], ["Deny", "⌫"]]);
      expect(reached(answers)).toEqual(new Set(["no"]));
    }
  });

  it("answer nothing by a key for another place", () => {
    expect(hints(placeCommandAnswers(true))).toEqual([["Deny", null], ["Yes", null], ["Yes always", null]]);
    expect(placeCommandAnswers(false).rows.map(row => row.name)).toEqual(["Deny", "Yes"]);
    expect(reached(placeCommandAnswers(true)).size).toBe(0);
  });

  it("grant nothing that lasts with the key that sends a message", () => {
    expect(hints(request(CLAUDE), false, "mod-enter")[1]).toEqual(["Allow all commands in this chat", null]);
    expect(answerFor(request(CLAUDE), press("Enter", { meta: true }), "mod-enter")).toBeNull();
  });

  it("leave one key with a text in the box: the one that says No", () => {
    for (const answers of [request(CLAUDE), request(CLAUDE, { requiresExplicitApproval: true }), placeCommandAnswers(true)]) {
      const marked = answers.rows.filter(row => answerHint(answers, row, { written: true, sends: "enter" }));
      expect(marked).toHaveLength(1);
      expect(marked[0]!.no).toBe(true);
    }
  });

  it("take a text along with one No only", () => {
    const two = request([option("a", "allow_once"), option("b", "reject_once", "No"), option("c", "reject_always", "Never")], { useOptionNames: true });
    expect(two.rows.filter(row => row.no).map(row => row.id)).toEqual(["b"]);
  });
});
