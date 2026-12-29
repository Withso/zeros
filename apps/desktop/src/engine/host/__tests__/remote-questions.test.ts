import type { QuestionRequest, QuestionSpec } from "@zeros/protocol/agent-events";
import { answersRemoteQuestions, REMOTE_QUESTION_LIMITS, RemoteQuestionsSchema } from "@zeros/protocol/remote-questions";
import { describe, expect, it } from "vitest";
import { questionAnswer, questionResponse, shownQuestion } from "../remote-questions";

const question = (over: Partial<QuestionSpec> = {}): QuestionSpec => ({ id: "q1", prompt: "?", options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }], allowOther: false, ...over });
const request = (questions: QuestionSpec[], over: Partial<QuestionRequest> = {}) =>
  ({ sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking: true, questions, ...over }) as QuestionRequest;

describe("what a person elsewhere is shown of a question", () => {
  it("keeps to what an app reads, however long the agent writes", () => {
    const long = "x".repeat(9_000), shown = shownQuestion(request(Array.from({ length: 4 }, (_, n) => question({ id: `q${n}`, prompt: long, options: [{ id: "a", label: "A", description: long }] }))));
    if (typeof shown === "string") throw new Error(shown);
    expect(RemoteQuestionsSchema.parse(shown.questions)).toHaveLength(4);
    expect(shown.prompt.length).toBeLessThanOrEqual(16_384);
  });

  it("lets several be picked where the agent doesn't say, as Local's card does", () => {
    const several = (multiSelect?: boolean) => shownQuestion(request([question({ multiSelect })]));
    expect([several(), several(true), several(false)]).toMatchObject([true, true, false].map(value => ({ questions: [{ several: value }] })));
  });

  it("shows one question that has no such form by its text alone, and never several of them", () => {
    const odd: Array<[Partial<QuestionSpec>, Partial<QuestionRequest>]> = [
      [{}, { allowDecline: true }],
      [{ presentation: "one_click_approval" }, {}],
      [{ options: [{ id: "none", label: "None", exclusive: true }] }, {}],
      [{ options: [{ id: "open", label: "Open", externalAction: { kind: "open-url", url: "https://example.com/" } }] }, {}],
      [{ options: [{ id: "long", label: "x".repeat(REMOTE_QUESTION_LIMITS.label + 1) }] }, {}],
      [{ options: Array.from({ length: 5 }, (_, n) => ({ id: `${n}`, label: `${n}` })) }, {}],
    ];
    for (const [spec, over] of odd) {
      expect(shownQuestion(request([question(spec)], over))).toEqual({ prompt: expect.stringContaining("Choices: ") });
      expect(shownQuestion(request([question(spec), question()], over))).toBe("form");
    }
    expect(shownQuestion(request([question({ secret: true })]))).toBe("secret");
    expect(shownQuestion(request([]))).toBe("form");
  });
});

describe("a person's answer", () => {
  it("maps a text to the choice it names, to free text, or to a dismissal", () => {
    const answered = (answer: object) => ({ outcome: { outcome: "answered", answers: [{ questionId: "q1", ...answer }] } }), dismissed = { outcome: { outcome: "dismissed" } };
    expect(questionAnswer(request([question()]), "YES")).toEqual(answered({ selectedOptionIds: ["o1"] }));
    expect(questionAnswer(request([question({ allowOther: true })]), " other ")).toEqual(answered({ selectedOptionIds: [], freeText: "other" }));
    expect(questionAnswer(request([question({ options: [] })]), "free")).toEqual(answered({ selectedOptionIds: [], freeText: "free" }));
    expect(questionAnswer(request([question()]), "other")).toEqual(dismissed);
    expect(questionAnswer(request([question({ allowOther: true })]), "  ")).toEqual(dismissed);
    expect(questionResponse(request([question(), question({ id: "q2" })]), { text: "yes" })).toEqual(dismissed);
  });

  it("restores native ids without splitting labels or notes at commas", () => {
    const asked = request([question({ multiSelect: false, allowOther: true, options: [{ id: "o0", label: "Postgres, managed" }] })]);
    const text = "only for new tables, please";
    expect(questionResponse(asked, { answers: [{ choices: [0], text }] })).toEqual({
      outcome: { outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["o0"], freeText: text }] },
    });
  });

  it("accepts an older app's full-length note alongside multiple choices", () => {
    const asked = request([question({ multiSelect: true, allowOther: true })]);
    const text = "x".repeat(REMOTE_QUESTION_LIMITS.answer);
    expect(questionResponse(asked, { answers: [{ choices: [0, 1], text }] })).toEqual({
      outcome: { outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["o1", "o2"], freeText: text }] },
    });
  });

  it("counts only when it answers every question as it was asked", () => {
    const one = { prompt: "?", choices: [{ label: "A" }, { label: "B" }], several: false, other: false };
    const fits = (questions: Array<Partial<typeof one>>, answers: Parameters<typeof answersRemoteQuestions>[1]) => answersRemoteQuestions(questions.map(over => ({ ...one, ...over })), answers);
    expect(fits([{}], [{ choices: [1] }])).toBe(true);
    expect(fits([{}, {}], [{ choices: [1] }])).toBe(false);
    expect(fits([{}], [{ choices: [1] }, { choices: [0] }])).toBe(false);
    expect(fits([{}], [{ choices: [2] }])).toBe(false);
    expect(fits([{}], [{ choices: [] }])).toBe(false);
    expect(fits([{}], [{ choices: [0, 1] }])).toBe(false);
    expect(fits([{ several: true }], [{ choices: [0, 1] }])).toBe(true);
    expect(fits([{ several: true }], [{ choices: [0, 0] }])).toBe(false);
    expect(fits([{}], [{ choices: [], text: "own" }])).toBe(false);
    expect(fits([{ other: true }], [{ choices: [], text: "own" }])).toBe(true);
    expect(fits([{ other: true }], [{ choices: [], text: "  " }])).toBe(false);
    expect(fits([{ other: true }], [{ choices: [0], text: "own" }])).toBe(true);
    expect(fits([{ other: true, several: true }], [{ choices: [0], text: "own" }])).toBe(true);
  });
});
