import { describe, expect, it } from "vitest";
import { detectMentionTrigger } from "@/renderer/features/agent/mentions";
import { insertReviewMention } from "../review-composer-mentions";

describe("@ files in a review box", () => {
  it("replaces the typed @ query with the path as inline code", () => {
    const body = "Compare with @app";
    const trigger = detectMentionTrigger(body, body.length)!;
    expect(insertReviewMention(body, trigger, { token: "`src/app.ts`" })).toEqual({
      body: "Compare with `src/app.ts` ",
      caret: "Compare with `src/app.ts` ".length,
    });
  });

  it("keeps the text after the caret and adds no second space", () => {
    const body = "See @ap please";
    const trigger = detectMentionTrigger(body, 7)!;
    expect(insertReviewMention(body, trigger, { token: "`src/app.ts`" })).toEqual({
      body: "See `src/app.ts` please",
      caret: "See `src/app.ts`".length,
    });
  });
});
