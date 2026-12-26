// A Bot's composer: the chat composer's surface and controls with text only.
// Enter sends, Shift+Enter breaks the line; while a turn runs Send queues the
// message and Stop ends only the current request. The model pill names the
// Bot's agent, model, effort and Fast, and opens New Bot's menu where the
// service can change them.

import { forwardRef, type KeyboardEvent } from "react";
import { ChevronDown, Square } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import {
  PromptInput,
  PromptInputBody,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputToolbar,
  PromptInputTools,
} from "../../shared/ui/primitives/elements/prompt-input";
import { Button } from "../../shared/ui/primitives/button";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { AgentIcon } from "../agent/agent-icon";
import { COMPOSER_SEND_CLS, COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS } from "../agent/composer-shell";
import type { BotOptions } from "../../platform/cloud-bots";
import { BotModelMenu } from "./bot-model-menu";
import type { ModelChoice } from "./bots-model";

const MODEL_PILL_CLS = "text-fg2 inline-flex h-7 items-center gap-1.5 px-1.5 text-xs leading-4.5";

export interface BotComposerProps {
  name: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  agent: string;
  modelSummary: string;
  /** Without it the model is only a name. */
  modelMenu?: { options: BotOptions; choice: ModelChoice; onChange: (choice: ModelChoice) => void; disabled: boolean } | null;
  /** A turn runs: Stop shows beside Send. */
  running: boolean;
  stopping: boolean;
  onStop: () => void;
  /** Editing a queued message: Enter saves it, Escape cancels. */
  editing: boolean;
  onCancelEdit: () => void;
  /** ArrowUp in an empty composer selects the newest queued message. */
  onArrowUpEmpty?: () => void;
  disabledReason?: string;
  /** Replaces the field's hint while something else has to happen before a send. */
  hint?: string;
}

export const BotComposer = forwardRef<HTMLTextAreaElement, BotComposerProps>(function BotComposer(props, ref) {
  const { value, editing, running } = props;
  const canSubmit = value.trim().length > 0 && !props.disabledReason;
  const hint = editing ? "Edit queued message" : props.hint ?? `Message ${props.name}`;
  const modelName = (
    <>
      <AgentIcon agentId={props.agent} iconUrl={null} size={12} />
      {props.modelSummary}
    </>
  );
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (canSubmit) props.onSubmit();
      return;
    }
    if (event.key === "Escape" && editing) {
      event.preventDefault();
      props.onCancelEdit();
      return;
    }
    if (event.key === "ArrowUp" && !value && props.onArrowUpEmpty) {
      event.preventDefault();
      props.onArrowUpEmpty();
    }
  };
  return (
    <PromptInput
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) props.onSubmit();
      }}
      data-bot-composer=""
    >
      <PromptInputBody className={cn(COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS, "border")}>
        <PromptInputTextarea
          ref={ref}
          value={value}
          onChange={(event) => props.onChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={hint}
          aria-label={hint}
          // The block-end toolbar makes the group a centred column: the field must span it.
          className="max-h-60 w-full self-stretch text-left text-reading"
          data-bot-input=""
        />
        <PromptInputToolbar>
          <PromptInputTools>
            <span className="inline-flex" data-bot-model-pill="">
              {props.modelMenu ? (
                <BotModelMenu
                  {...props.modelMenu}
                  triggerClassName={cn(MODEL_PILL_CLS, "rounded-md outline-none enabled:hover:bg-selected-bg enabled:hover:text-fg1 data-[state=open]:bg-selected-bg data-[state=open]:text-fg1 focus-visible:inset-ring focus-visible:inset-ring-accent")}
                  triggerLabel={`Model: ${props.modelSummary}`}
                >
                  {modelName}
                  {!props.modelMenu.disabled && <ChevronDown className="text-fg3 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />}
                </BotModelMenu>
              ) : <span className={MODEL_PILL_CLS}>{modelName}</span>}
            </span>
          </PromptInputTools>
          <span className="flex items-center gap-1.5">
            {running && !editing && (
              <Tooltip label="Stop">
                <Button
                  type="button"
                  variant="secondary"
                  size="icon"
                  className={cn(COMPOSER_SEND_CLS, "rounded-full")}
                  aria-label="Stop"
                  loading={props.stopping}
                  onClick={props.onStop}
                  data-bot-stop=""
                >
                  <Square className="size-3 fill-current" />
                </Button>
              </Tooltip>
            )}
            <PromptInputSubmit
              className={COMPOSER_SEND_CLS}
              disabled={!canSubmit}
              aria-description={props.disabledReason}
              aria-label={editing ? "Save message" : "Send message"}
              data-bot-send=""
            />
          </span>
        </PromptInputToolbar>
      </PromptInputBody>
    </PromptInput>
  );
});
