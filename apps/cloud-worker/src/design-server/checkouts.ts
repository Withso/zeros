import { relative, resolve } from "node:path";
import { DESIGN_DIRECTORIES_CAPABILITY } from "@zeros/design-runtime/directories";
import { DESIGN_FRAMES_CONFIRM_CAPABILITY } from "@zeros/design-runtime/frame-confirm";
import { DESIGN_CANVAS_ITEMS_CAPABILITY } from "@zeros/protocol/design-canvas-items";
import { DESIGN_CATALOG_READ_CAPABILITY, DESIGN_CATALOG_WIDE_BATCHES_CAPABILITY, DESIGN_COMPONENT_BINDINGS_CAPABILITY, DESIGN_COMPONENT_IDENTITY_CAPABILITY,
  DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY,
  DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY,
  DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY } from "@zeros/protocol/design-catalog";
import { DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_THUMBNAILS_CAPABILITY, DESIGN_THUMBNAILS_PREPARE_CAPABILITY, DESIGN_THUMBNAILS_STORE_CAPABILITY } from "@zeros/protocol/design-capture";
import { DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY } from "@zeros/protocol/design-relocation";
import { DESIGN_SOURCE_SURFACES_CAPABILITY } from "@zeros/protocol/design-surface";
import type { WorkspaceScope } from "../workspace/scope";
import type { DesignHostCheckout } from "./host-state";

/** The desktop engine's Local Design capabilities this VM serves. Recordings need the desktop's recorder;
 * frame changes need a pushed DB_CHANGED, so a Cloud canvas re-reads on each Git refresh instead. */
export const DESIGN_ENGINE_CAPABILITIES: readonly string[] = [DESIGN_CATALOG_READ_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY,
  DESIGN_SOURCE_SURFACES_CAPABILITY, DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_COMPONENT_IDENTITY_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY,
  DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, DESIGN_COMPONENT_BINDINGS_CAPABILITY,
  DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY,
  DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, DESIGN_THUMBNAILS_STORE_CAPABILITY, DESIGN_CANVAS_ITEMS_CAPABILITY,
  DESIGN_CATALOG_WIDE_BATCHES_CAPABILITY, DESIGN_FRAMES_CONFIRM_CAPABILITY, DESIGN_DIRECTORIES_CAPABILITY];
/** Served as well where this VM has a browser to draw frames with. */
export const DESIGN_PICTURE_CAPABILITIES: readonly string[] = [DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_THUMBNAILS_CAPABILITY, DESIGN_THUMBNAILS_PREPARE_CAPABILITY];

/** The desktop engine's Git-index and ref transitions among Design operations (WorkspaceService's SERIALIZED_GIT_MUTATION_OPS). */
export const GIT_MUTATIONS = new Set(["design.initialize", "design.directory.change", "design.stage", "design.unstage", "design.commit"]);
/** Operations that write the active document or its canvas context (WorkspaceService's DESIGN_DOCUMENT_MUTATIONS). */
export const DESIGN_DOCUMENT_MUTATIONS = new Set([
  "design.page.create", "design.page.rename", "design.page.delete", "design.canvas.item.put", "design.canvas.item.delete",
  "design.themes.update", "design.component.move", "design.transaction.apply", "design.review.resolve", "design.history.undo",
  "design.history.redo", "design.token.update", "design.selection.set", "design.screenshot.set", "design.runtime.audit",
  "design.frame.create", "design.frame.rename", "design.frame.duplicate", "design.frame.delete", "design.canvas.update",
  "design.frames.move", "design.node.styles", "design.node.transfer", "design.node.text", "design.node.html", "design.asset.insert",
  "design.stage", "design.unstage", "design.save", "design.commit",
]);
/** Whether an operation can change the checkout (the worker holds its checkout refresh and idle stop while it runs). */
export function isDesignEngineWrite(op: string): boolean {
  return GIT_MUTATIONS.has(op) || DESIGN_DOCUMENT_MUTATIONS.has(op);
}
/** Each checkout under the desktop key that names it: the workspace's key for one repository, `<key>/<folder>` for each of several. */
export function designCheckoutsFor(scope: WorkspaceScope): DesignHostCheckout[] {
  const key = `cloud://${scope.workspace.organizationId}/${scope.workspace.id}`.toLowerCase();
  return scope.repositories.map(entry => ({
    id: scope.several ? `${key}/${relative(scope.workspaceRoot, resolve(entry.checkoutPath))}` : key,
    path: resolve(entry.checkoutPath),
    organizationId: scope.workspace.organizationId.toLowerCase(),
    repository: entry.repository,
    branch: entry.branch,
    baseBranch: entry.baseBranch,
  }));
}
