import { useCallback, useEffect, useRef, type ReactNode, type Ref } from "react";
import { CornerDownLeft, Paperclip, Plus } from "lucide-react";

import type { ComposerEditorApi } from "../../features/agent/composer-editor";
import { ComposerResizeEdge } from "../../features/agent/composer-resize-edge";
import { COMPOSER_FILE_ACCEPT, COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS, ComposerDropVeil } from "../../features/agent/composer-shell";
import { useAttachFilesShortcut } from "../../features/agent/use-attach-files-shortcut";
import { useShortcutAriaKeys, useShortcutText } from "../../state/shortcuts";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { Button } from "../../shared/ui";
import { cn } from "../../shared/ui/cn";
import { ZerosSpinner } from "../../shared/ui/loading";
import { Tooltip } from "../../shared/ui/primitives";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuShortcut, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { PromptInput, PromptInputBody, PromptInputToolbar, PromptInputTools } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { ButtonShortcut } from "../../shared/ui/primitives/kbd";
import { sendKeyNames, useSendKey } from "../../features/settings/send-key";

export interface CreateBoxProps {
  composer: ComposerEditorApi;
  active: boolean;
  /** Whether the prompt takes text: it needs somewhere to keep it. */
  writable: boolean;
  /** The caret goes into the prompt once it takes text. The page asks for this when Create opens;
   *  `onFocused` clears the request and returns what was typed before the prompt was there. */
  focusOnReady?: boolean;
  onFocused?: () => string | void;
  /** The "+" menu. Left out where the place takes no files. */
  attach?: { label: string; disabled: boolean; /** Rows above "Add attachment". */ menu?: ReactNode };
  /** Above the prompt, inside the card. */
  above?: ReactNode;
  /** The agent, model and mode of the first chat. */
  pills: ReactNode;
  /** Shown in place of the prompt and its pills. They stay mounted, so what was typed comes back. */
  instead?: ReactNode;
  create: {
    onCreate(): void;
    busy: boolean;
    disabled?: boolean;
    /** Why Create does nothing now. The button stays in reach, so its tooltip can say it. */
    off?: string;
    /** What the tooltip says in place of how to create without sending. */
    hint?: string;
    buttonRef?: Ref<HTMLButtonElement>;
  };
  /** Dialogs of the place. */
  children?: ReactNode;
}

/**
 * The box of the Create page: the prompt, "+", drop, height and the Create button. There is one, for This Mac, Cloud and a
 * person's other computers. What differs between them comes in from the place: the editor's options, the pills, and what
 * Create does.
 */
export function CreateBox({ composer, active, writable, focusOnReady = false, onFocused, attach, above, pills, instead, create, children }: CreateBoxProps) {
  const attachKeys = useShortcutText("attach-files"), attachAriaKeys = useShortcutAriaKeys("attach-files");
  const { editor, focus, insertFiles, editorContent, suggestionPopup, imagePreviewOverlay, dragActive, dragHandlers } = composer;
  const sendKey = useSendKey(), cardRef = useRef<HTMLDivElement | null>(null), fileInputRef = useRef<HTMLInputElement | null>(null);
  const openFilePicker = useCallback(() => fileInputRef.current?.click(), []);
  useAttachFilesShortcut(cardRef, active && !!attach && !attach.disabled && !instead, openFilePicker);

  useEffect(() => {
    editor?.setEditable(active && writable);
  }, [active, editor, writable]);
  // Opening Create (⌘N or the sidebar) puts the caret in its prompt, so keys
  // typed right away land there, once the prompt can take input. Switching
  // placement later remounts this box without the request, so keyboard
  // focus on those controls stays put. An open dialog or menu keeps focus.
  const focused = useLatestCallback(() => onFocused?.() || "");
  useEffect(() => {
    if (!focusOnReady || !active || !editor || !writable) return;
    const early = focused();
    // A menu animating closed (the one that opened Create) no longer owns focus.
    const owner = document.activeElement?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]');
    if (owner && owner.getAttribute("data-state") !== "closed" && !owner.closest("[inert], [aria-hidden='true']") &&
      !owner.contains(editor.view.dom)) return;
    focus();
    if (early && editor.isEditable) editor.view.dispatch(editor.state.tr.insertText(early));
  }, [focusOnReady, active, editor, writable, focus, focused]);

  const handleFileInput = async (files: FileList | null) => {
    await insertFiles(files);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };
  const { busy, off } = create, said = off ?? create.hint;
  const hidden = instead ? { inert: "" } : {};
  return (
    <div
      ref={cardRef}
      data-dispatcher-composer=""
      className={cn(
        "relative flex w-full min-w-0 flex-col border px-3.5 py-3",
        COMPOSER_SURFACE_CLS,
        COMPOSER_SURFACE_RADIUS,
      )}
      {...(instead ? {} : (dragHandlers ?? {}))}
    >
      <ComposerResizeEdge enabled={active && !instead} />
      {/* @ / # / slash pickers anchor to this surface (position: relative). */}
      {!instead && suggestionPopup}
      {!instead && dragActive && <ComposerDropVeil />}
      <PromptInput
        onSubmit={(e) => {
          e.preventDefault();
          // Only the explicit Create control may submit this form. Editor
          // keyboard submission has its own handler; a nested pill/menu
          // button must never accidentally acquire create authority.
          const submitter = (e.nativeEvent as SubmitEvent).submitter;
          if (!submitter?.hasAttribute("data-create-submit")) return;
          create.onCreate();
        }}
      >
        <PromptInputBody className="items-stretch gap-0 rounded-none border-0 bg-transparent p-0 shadow-none has-[[data-slot=input-group-control]:focus-visible]:ring-0">
          {instead}
          <div data-dispatcher-prompt="" className={instead ? "hidden" : "contents"} {...hidden}>
            {above}
            {editorContent}
          </div>
          <PromptInputToolbar className="min-w-0 flex-nowrap gap-1.5 px-0 pt-1 pb-1">
            {/* gap-0.5: exactly 2px between + / configured model / permission,
                matching the chat composer. */}
            <PromptInputTools className={instead ? "hidden" : "min-w-0 flex-nowrap gap-0.5"} {...hidden}>
              {/* Actions deferred past menu-close so the file dialog / modal
                  don't fight Radix's focus-restore. */}
              {attach && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton size="standard" type="button" label={attach.label} disabled={attach.disabled} className="rounded-sm">
                      <Plus size={14} />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" side="top">
                    {/* Opens upward: the usual action sits next to the button
                        and starts highlighted. */}
                    {attach.menu}
                    <DropdownMenuItem
                      data-initial-focus=""
                      aria-keyshortcuts={attachAriaKeys}
                      onSelect={() => window.setTimeout(openFilePicker, 0)}
                    >
                      <Paperclip size={14} />
                      Add attachment
                      {attachKeys && <DropdownMenuShortcut aria-hidden="true">{attachKeys}</DropdownMenuShortcut>}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {attach && (
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={COMPOSER_FILE_ACCEPT}
                  multiple
                  style={{ display: "none" }}
                  onChange={(e) => void handleFileInput(e.target.files)}
                />
              )}
              {pills}
            </PromptInputTools>
            <Tooltip label={said ?? (instead ? undefined : "Create without sending")} shortcut={said ? undefined : "⌥↵"}>
              <Button
                ref={create.buttonRef}
                variant="primary"
                type="submit"
                data-create-submit=""
                aria-keyshortcuts={sendKey === "enter" ? undefined : sendKeyNames(sendKey).aria}
                className="h-7 gap-1.5"
                aria-label={busy ? "Create" : undefined}
                aria-busy={busy || undefined}
                disabled={busy || create.disabled}
                aria-disabled={off ? true : undefined}
              >
                {busy ? (
                  <span aria-hidden="true" className="flex"><ZerosSpinner size={14} tone="inverted" /></span>
                ) : (
                  <>
                    <span>Create</span>
                    {sendKey === "enter" ? <CornerDownLeft className="size-3" /> : <ButtonShortcut keys={sendKeyNames(sendKey).glyph} />}
                  </>
                )}
              </Button>
            </Tooltip>
          </PromptInputToolbar>
        </PromptInputBody>
      </PromptInput>
      {imagePreviewOverlay}
      {children}
    </div>
  );
}
