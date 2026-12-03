import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PromptInputSubmit } from "../elements/prompt-input";

function classes(status: "ready" | "submitted" | "streaming" | "error") {
  const markup = renderToStaticMarkup(
    createElement(PromptInputSubmit, { status }),
  );
  const attribute = markup.match(/class="([^"]*)"/)![1]!.replaceAll("&amp;", "&");
  return new Set(attribute.split(/\s+/));
}

describe("PromptInputSubmit press feedback", () => {
  it("gives Send a reduced-motion-safe pointer press state, but not Stop", () => {
    const send = classes("ready");
    expect(send).toContain("motion-safe:active:not-focus-visible:scale-[0.97]");
    expect(send).toContain("duration-fast");

    const stop = classes("streaming");
    expect(stop).not.toContain("motion-safe:active:not-focus-visible:scale-[0.97]");

    const retry = classes("error");
    expect(retry).toContain("motion-safe:active:not-focus-visible:scale-[0.97]");

    const submitted = classes("submitted");
    expect(submitted).not.toContain("motion-safe:active:not-focus-visible:scale-[0.97]");
  });
});
