import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { Input, toast } from "../../shared/ui/primitives";
import { DesignCardRow } from "./design-inspector-kit";
import { designTextTakesLinks } from "./design-marked-text";
import type { DesignMarkedWords } from "./design-marked-text-field";
import { useDesignFieldOverlays } from "./design-field-overlays";
import { designShownLink, designTypedLink, type DesignLinkLook } from "./design-word-links";
import { designTokenOf } from "./design-word-styles";
import { designRuntimeFrameState } from "./state/design-runtime-store";
import type { DesignWordsEdit } from "./state/design-words";
import {
  DESIGN_FRAME_DOCUMENT_MAX_AGE_MS, designFrameDocumentCache, designFrameDocumentKey, fetchDesignFrameDocument,
} from "./state/design-workspace-cache";

/** A message in the card was seen when the card stays open this long. */
const SEEN_MS = 1_000;

/** What the styles of this design say about a link in one of its texts. Without
 * a color the browser's own blue would show. */
export function designLinkLook(html: string, nodeId: string): DesignLinkLook {
  const page = new DOMParser().parseFromString(html, "text/html"), link = page.createElement("a"), sheet = new CSSStyleSheet();
  link.setAttribute("href", "#");
  (page.querySelector(`[data-oid="${CSS.escape(nodeId)}"]`) ?? page.body).append(link);
  const look: DesignLinkLook = {};
  const read = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule) {
        const { color, textDecorationLine: line } = rule.style;
        if ((color || line) && link.matches(rule.selectorText)) Object.assign(look, color && { color }, line && { line });
      } else if (rule instanceof CSSGroupingRule) read(rule.cssRules);
    }
  };
  for (const { textContent } of page.querySelectorAll("style")) {
    sheet.replaceSync(textContent ?? "");
    read(sheet.cssRules);
  }
  return look;
}

/** Where the marked words lead. Typing an address makes them a link, emptying
 * the field ends it. */
export function DesignWordsLinkRow({ edit, words, resolve }: {
  edit: DesignWordsEdit;
  words: DesignMarkedWords;
  /** The value of a token, for painting. */
  resolve(token: string): string | null | undefined;
}) {
  const { workspaceId, frame, sourceVersion, nodeId, field } = edit;
  const [takes] = useState(() => designTextTakesLinks(designRuntimeFrameState(workspaceId, frame)?.snapshot?.tree ?? [], nodeId));
  const { address, mixed } = words.link, shown = mixed ? "" : designShownLink(address, frame);
  const [draft, setDraft] = useState(shown);
  useLayoutEffect(() => setDraft(shown), [shown, words.words]);
  const overlays = useDesignFieldOverlays(), fieldRef = useRef<HTMLDivElement>(null), skipRef = useRef(false);
  const lookRef = useRef<DesignLinkLook | null>(null), refusedRef = useRef<{ at: number; kept: string } | null>(null);
  // A press outside closes the card, and with it what it had to say.
  useLayoutEffect(() => () => {
    const refused = refusedRef.current;
    if (refused && performance.now() - refused.at < SEEN_MS) toast.error("Link takes a web address", { description: refused.kept || undefined });
  }, []);
  const readLook = () => {
    if (lookRef.current) return;
    lookRef.current = {};
    const key = designFrameDocumentKey(workspaceId, frame, sourceVersion);
    // Without an answer the words keep their color.
    void designFrameDocumentCache.load(key, () => fetchDesignFrameDocument(key), { maxAgeMs: DESIGN_FRAME_DOCUMENT_MAX_AGE_MS })
      .then(({ srcDoc }) => { lookRef.current = designLinkLook(srcDoc, nodeId); }, () => {});
  };
  const settle = useLatestCallback(() => {
    if (skipRef.current || draft === shown) return;
    const next = designTypedLink(draft, frame);
    if (next === null) {
      const kept = shown ? `Kept ${shown}.` : "";
      setDraft(shown);
      refusedRef.current = { at: performance.now(), kept };
      if (fieldRef.current) overlays.showFieldMessage(fieldRef.current, `Link takes a web address here. ${kept}`.trim(), "error");
      return;
    }
    const look = lookRef.current ?? {}, token = designTokenOf(look.color);
    field.link(next, token ? { ...look, color: resolve(token) ?? "inherit" } : look);
  });
  if (!takes) return null;
  return (
    <DesignCardRow label="Link">
      <div ref={fieldRef} className="zd-field min-w-0 flex-1" data-design-field-label="Link">
        <Input
          aria-label="Link"
          value={draft}
          placeholder={mixed ? "Mixed" : "Address"}
          spellCheck={false}
          autoComplete="off"
          className="h-full px-2"
          onFocus={(event) => { readLook(); event.currentTarget.select(); }}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={settle}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.nativeEvent.isComposing || event.key !== "Enter" && event.key !== "Escape") return;
            event.preventDefault();
            skipRef.current = event.key === "Escape";
            if (skipRef.current) setDraft(shown);
            field.focus();
            skipRef.current = false;
          }}
        />
      </div>
    </DesignCardRow>
  );
}
