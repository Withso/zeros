import { defaultRegistry } from "../../renderers/registry";
import type { RendererRegistry } from "../../renderers/types";
import { isStep } from "./steps/step-rows";
import { StepEvent, ThoughtStep } from "./steps/step-views";

let registry: RendererRegistry | undefined;

/** What draws each message in the new agent chat. Where nothing new is named it's today's. Made when it's first asked for, because both sides know each other's parts. */
export const nextRegistry = (): RendererRegistry => registry ??= {
  ...defaultRegistry,
  text: { ...defaultRegistry.text, thought: ThoughtStep as never },
  toolMatchers: [{ match: isStep, render: StepEvent }, ...defaultRegistry.toolMatchers],
};
