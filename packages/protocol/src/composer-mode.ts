import { z } from "zod";

/** Product authoring intent, independent of provider permissions and Plan. */
export const composerModeSchema = z.enum(["code", "design"]);
export type ComposerMode = z.infer<typeof composerModeSchema>;
export const composerModeSnapshotSchema = z
  .object({
    mode: composerModeSchema,
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type ComposerModeSnapshot = z.infer<typeof composerModeSnapshotSchema>;

export const DESIGN_MCP_SERVER = "design-draft";
/** Retain the API-only method for an execution policy that requires semantic writes. */
export type DesignAuthoringMethod = "native" | "api";

export const CLOUD_EXECUTION_NOTICE =
  "This execution runs in a cloud workspace VM, which is the isolation boundary. There is no agent sandbox; agents share the non-root engine identity and can read engine and other-conversation state.";

export const DESIGN_FRAME_AUTHORING_INSTRUCTION =
  "Design frames render HTML, CSS and supported local assets. Use CSS @keyframes for animation and CSS transitions for visual states. Authored scripts, inline event handlers, JSX/TSX and application logic do not run in a frame. Represent controls as visual states; live components will use separate Code layers. Normal shell, Node and Python tools may generate and validate source. Preserve stable frame IDs and viewport dimensions, and verify the actual rendered frame. When implementing an application from a frame reference, follow that application's normal source and runtime conventions.";

/** Keep this separate from DESIGN_FRAME_AUTHORING_INSTRUCTION; migration matches historical rules.md templates that embed that string. */
const DESIGN_LAYER_NAMING_INSTRUCTION =
  'Give Design layers meaningful names. Rename a frame through its title in meta/canvas.json; name any element with data-name="Layer name" (up to 80 characters). Preserve its data-oid, HTML id, accessibility labels and source filename. These names appear in the Layers panel and can also be edited inline.';

/** Serialized composer modes remain readable; task intent comes from the request. */
export function composerModeInstruction(
  _mode: ComposerMode,
  _revision?: number,
  method: DesignAuthoringMethod = "native",
): string {
  const intent = "Follow the user's request. Design work belongs in the active Design directory and page. When a frame is attached from the Design tab, default to editing Design source unless the user asks to implement application code.";
  if (method === "api") {
    return `${intent} ${CLOUD_EXECUTION_NOTICE} ${DESIGN_FRAME_AUTHORING_INSTRUCTION} ${DESIGN_LAYER_NAMING_INSTRUCTION} Author designs through the Design API in this execution. Read design_capabilities for the active directory, page catalog and activePageId before editing. Use design_frame_create for new frames and design_frame_duplicate for copies. Supply the intended pageId when several pages exist; omission is accepted only for a single page. The active-page hint is context, so explicitly pass its ID when that is the user's target. Use design_document_open to obtain the exact revision, then design_transaction_apply for supported semantic edits. Reuse the same request ID and body after a lost reply; refresh stale revisions before preparing a new edit. Inspect, styles, validate and capture remain available helpers. No proposal or separate Design session is needed. Provider Plan and permission settings still apply. Use Zeros lifecycle operations for registration at meta/design.toml.`;
  }
  return `${intent} Use your normal Read, Write, Edit, patch and Bash tools for authorized Code and Design work. No Design API apply or publish is required. ${DESIGN_FRAME_AUTHORING_INSTRUCTION} ${DESIGN_LAYER_NAMING_INSTRUCTION} Before Design work, read the Zeros Design skill named in context and the directory's root rules.md and meta/canvas.json, then the relevant source. Each page has a folder: create frames by writing <page.folder>/<name>.html and adding stable IDs, source paths and bounds to meta/canvas.json frames and that page's frames array; follow the active page named in context unless the user says otherwise. Registration at meta/design.toml changes only through Zeros lifecycle operations. Provider Plan and permission settings still apply. Saving never stages or commits; re-read changed files before editing and preserve concurrent work.`;
}
