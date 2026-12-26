import { designBackgroundWork } from "./design-background-work";
import { DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, designCatalogOwnerSchema, designPageHashesSchema, type DesignCatalogFrame, type DesignCatalogOwner } from "@zeros/protocol/design-catalog";
import { DESIGN_FRAMES_CONFIRM_LIMIT, designPreparedFrameKey, type DesignFramesConfirmation } from "@zeros/design-runtime/frame-confirm";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import { getActiveBridge } from "../../../platform/bridge/active-bridge";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { workspaceOp } from "../../../platform/bridge/workspace-bridge";
import { isDesignWorkspaceSnapshotWire, type DesignWorkspaceSnapshotWire } from "../../../platform/bridge/design-bridge";
import { DesignCatalogReadAdapter } from "./design-catalog-read-adapter";

let intent = 0;
const readers = new WeakMap<RuntimeClient, DesignCatalogReadAdapter>();

type FrameDescription = NonNullable<DesignWorkspaceSnapshotWire["preparation"]>["descriptions"][number];
const describeFrame = (frame: DesignCatalogFrame): FrameDescription => ({ preparation: "unprepared" as const,
  file: frame.source, frameId: frame.id, pageId: frame.pageId, title: frame.title,
  kind: frame.kind === "text" ? "text" as const : "frame" as const,
  x: frame.x, y: frame.y, width: frame.width, height: frame.height, z: frame.z });

/** Mutation replies carry every descriptor, or only resent pages, but read
 * only affected source. Unchecked same-owner frames retain pixels until
 * on-demand preparation. */
export function projectDesignMutationSnapshot(previous: DesignWorkspaceSnapshotWire | undefined, next: DesignWorkspaceSnapshotWire): DesignWorkspaceSnapshotWire {
  if (!next.mutationCatalog && !next.pageCatalog) return next;
  const { mutationCatalog, pageCatalog, ...snapshot } = next;
  const sameOwner = !!previous && previous.directoryId === next.directoryId && previous.lint.workspacePath === next.lint.workspacePath &&
    previous.protocolCapability === next.protocolCapability;
  let descriptions: FrameDescription[];
  let paged: Pick<NonNullable<DesignWorkspaceSnapshotWire["preparation"]>, "pageHashes" | "stalePages"> = {};
  let pages = snapshot.pages;
  if (pageCatalog) {
    // A page the engine did not resend keeps its confirmed descriptions only
    // while its hash still matches; otherwise it is shown stale and revalidated.
    const prior = sameOwner ? previous.preparation : undefined;
    const held = new Map<string, FrameDescription[]>();
    for (const description of prior?.descriptions ?? []) {
      const list = held.get(description.pageId!);
      if (list) list.push(description);
      else held.set(description.pageId!, [description]);
    }
    const resent = new Map<string, FrameDescription[]>();
    for (const frame of pageCatalog.frames) {
      const list = resent.get(frame.pageId);
      if (list) list.push(describeFrame(frame));
      else resent.set(frame.pageId, [describeFrame(frame)]);
    }
    const pageHashes: Record<string, string> = {};
    const stalePages: string[] = [];
    const byPage = pageCatalog.pages.map((page) => {
      const fresh = page.count === 0 ? [] : resent.get(page.id);
      if (fresh) {
        pageHashes[page.id] = page.hash;
        return fresh;
      }
      const kept = held.get(page.id) ?? [];
      if (prior?.pageHashes?.[page.id] === page.hash && kept.length === page.count) pageHashes[page.id] = page.hash;
      else stalePages.push(page.id);
      return kept;
    });
    descriptions = byPage.flat();
    // The catalog has no items; they change only with replies that resend
    // whole pages, so a same-owner page keeps its confirmed ones.
    const priorItems = new Map((sameOwner ? previous.pages ?? [] : []).flatMap((page) =>
      page.items || page.itemsNotShown !== undefined
        ? [[page.id, { items: page.items, itemsNotShown: page.itemsNotShown }] as const] : []));
    pages = pageCatalog.pages.map((page, index) => {
      const kept = priorItems.get(page.id);
      return { id: page.id, title: page.title, folder: page.folder,
        frameFiles: byPage[index]!.map((description) => description.file),
        frameIds: byPage[index]!.map((description) => description.frameId!),
        ...(kept?.items ? { items: kept.items } : {}),
        ...(kept?.itemsNotShown !== undefined ? { itemsNotShown: kept.itemsNotShown } : {}) };
    });
    paged = { pageHashes, ...(stalePages.length ? { stalePages } : {}) };
  } else descriptions = mutationCatalog!.frames.map(describeFrame);
  const retained = sameOwner ? new Map(previous.frames.map(frame => [frame.file, frame])) : new Map();
  const prepared = new Map(next.frames.map(frame => [frame.file, frame]));
  const catalogFiles = new Set(descriptions.map(description => description.file));
  const checked = new Set(next.lint.checkedFiles);
  // A frame the reply prepared without linting is linted in the background;
  // an earlier write's frame still waiting for its rows keeps waiting.
  const lintPending = [...new Set([...(sameOwner ? previous.preparation?.lintPending ?? [] : []),
    ...next.frames.map(frame => frame.file).filter(file => !checked.has(file))])].filter(file => catalogFiles.has(file));
  const relint = (sameOwner ? previous.preparation?.relint ?? [] : []).filter(file => catalogFiles.has(file) && !prepared.has(file));
  return { ...snapshot, ...(pages ? { pages } : {}),
    lint: sameOwner ? scopedLint(previous, next.lint, new Set(descriptions.map(description => description.file))) : next.lint,
    frames: descriptions.flatMap(description => {
    const frame = prepared.get(description.file) ?? retained.get(description.file);
    return frame?.frameId === description.frameId ? [frame] : [];
  }), preparation: { revision: (pageCatalog ?? mutationCatalog)!.revision, epoch: ++intent, descriptions,
    current: next.frames.map(frame => frame.file), errors: {}, ...paged,
    ...(relint.length ? { relint } : {}), ...(lintPending.length ? { lintPending } : {}) } };
}
/** A scoped reply lints only the files it names. Every other file keeps its
 * confirmed rows, except a frame that left the catalog. */
function scopedLint(previous: DesignWorkspaceSnapshotWire, lint: DesignWorkspaceSnapshotWire["lint"], catalog: ReadonlySet<string>): DesignWorkspaceSnapshotWire["lint"] {
  const checked = new Set(lint.checkedFiles);
  const frames = new Set([...(previous.preparation?.descriptions ?? []).map(description => description.file), ...previous.frames.map(frame => frame.file)]);
  const keeps = (file: string) => !checked.has(file) && (!frames.has(file) || catalog.has(file));
  const violations = previous.lint.violations.filter(violation => keeps(violation.file));
  // Files checked clean stay checked too, or the next preparation re-lints them.
  return { ...lint, checkedFiles: [...new Set([...previous.lint.checkedFiles.filter(keeps), ...lint.checkedFiles])],
    violations: violations.length ? [...violations, ...lint.violations] : lint.violations };
}

/** Each page lists exactly its descriptions, in order, and no description
 * sits outside the pages. */
function pagesListDescriptions(pages: DesignWorkspaceSnapshotWire["pages"], descriptions: readonly FrameDescription[]): pages is NonNullable<DesignWorkspaceSnapshotWire["pages"]> {
  if (!pages) return false;
  const byPage = new Map(pages.map((page) => [page.id, [] as string[]]));
  for (const description of descriptions) {
    const files = description.pageId === undefined ? undefined : byPage.get(description.pageId);
    if (!files) return false;
    files.push(description.file);
  }
  return pages.every((page) => {
    const files = byPage.get(page.id)!;
    return files.length === page.frameFiles.length && files.every((file, offset) => file === page.frameFiles[offset]);
  });
}

/** An unsupported/legacy layout gets one aggregate read through the ordinary
 * keyed snapshot cache. Transport/authority failures never cause a scan. */
export async function readDesignNavigation(workspaceId: string, previous?: DesignWorkspaceSnapshotWire): Promise<DesignWorkspaceSnapshotWire | null> {
  const bridge = getActiveBridge();
  if (!bridge?.supportsEngineCapability?.(DESIGN_LAZY_PREPARATION_CAPABILITY, workspaceId)) return null;
  const controller = new AbortController();
  const off = bridge.onStatusChange((status) => { if (status !== "connected") controller.abort(); });
  let reader = readers.get(bridge);
  if (!reader) readers.set(bridge, (reader = new DesignCatalogReadAdapter(bridge)));
  const pageScoped = bridge.supportsEngineCapability(DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, workspaceId);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const raw = await workspaceOp(bridge, "design.navigation.read", { workspaceId, ...(pageScoped ? { pageHashes: true } : {}) }, 15_000) as {
        unavailable?: string; snapshot?: DesignWorkspaceSnapshotWire; owner?: DesignCatalogOwner; catalogRevision?: string; pageHashes?: unknown;
      };
      controller.signal.throwIfAborted();
      if (getActiveBridge() !== bridge) throw new Error("Design navigation connection was retired.");
      if (raw.unavailable === "unsupported-layout" || raw.unavailable === "unsettled") return null;
      if (raw.unavailable === "stale" && attempt === 0) continue;
      const owner = designCatalogOwnerSchema.parse(raw.owner);
      if (owner.placement !== (isCloudWorkspace(workspaceId) ? "cloud" : "local") || owner.workspaceId !== workspaceId ||
        !isDesignWorkspaceSnapshotWire(raw.snapshot) || raw.snapshot.directoryId !== owner.directoryId ||
        raw.snapshot.frames.length !== 0 || !/^[a-f0-9]{64}$/.test(raw.catalogRevision ?? ""))
        throw new Error("Invalid Design navigation response.");
      const pages = raw.snapshot.pages;
      const sameOwner = previous?.directoryId === owner.directoryId && previous.lint.workspacePath === raw.snapshot.lint.workspacePath &&
        previous.protocolCapability === raw.snapshot.protocolCapability;
      // Within one engine process an unchanged revision names an unchanged
      // catalog, so complete same-owner descriptions need no batch reads.
      const prior = sameOwner ? previous.preparation : undefined;
      const held = prior !== undefined && prior.revision === raw.catalogRevision && !prior.stalePages?.length &&
        pagesListDescriptions(pages, prior.descriptions) ? prior.descriptions : null;
      let descriptions = held;
      if (!descriptions) {
        const authority = { owner, signal: controller.signal,
          isCurrent: () => getActiveBridge() === bridge && !controller.signal.aborted };
        const result = await reader.read(authority, ++intent);
        reader.retire(authority);
        controller.signal.throwIfAborted();
        if (result.status !== "coherent") {
          if (result.reason === "unsupported-layout" || result.reason === "unsettled") return null;
          if (result.reason === "stale" && attempt === 0) continue;
          throw new Error(`Design catalog is ${result.reason}.`);
        }
        if (result.catalog.revision !== raw.catalogRevision) {
          if (attempt === 0) continue;
          throw new Error("The Design catalog changed while opening.");
        }
        descriptions = result.catalog.frames.map(describeFrame);
        if (pages?.length !== result.catalog.pages.length || result.catalog.pages.some((page, index) =>
          pages[index]!.id !== page.id || pages[index]!.folder !== page.folder || pages[index]!.title !== page.title) ||
          !pagesListDescriptions(pages, descriptions))
          throw new Error("Invalid Design catalog page membership.");
      }
      const available = new Map(descriptions.map((frame) => [frame.file, frame]));
      // Keep confirmed same-owner pixels only. They stay unprepared until the
      // source/dependency read finishes, even when metadata revision is equal.
      const frames = previous?.directoryId === owner.directoryId && previous.lint.workspacePath === raw.snapshot.lint.workspacePath
        ? previous.frames.filter((frame) => {
          const description = available.get(frame.file);
          return description && description.frameId === frame.frameId;
        }) : [];
      // Hashes that do not name exactly these pages are dropped: writes then get
      // complete acknowledgements rather than trusting a partial page set.
      const hashes = pageScoped ? designPageHashesSchema.safeParse(raw.pageHashes) : undefined;
      const pageHashes = hashes?.success && Object.keys(hashes.data).length === pages!.length &&
        pages!.every((page) => Object.hasOwn(hashes.data, page.id)) ? hashes.data : undefined;
      return { ...raw.snapshot, frames, preparation: { revision: raw.catalogRevision!, epoch: ++intent,
        descriptions, current: [], errors: {}, ...(pageHashes ? { pageHashes } : {}) } };
    }
    throw new Error("The Design catalog changed while opening.");
  } finally { controller.abort(); off(); }
}

export interface DesignPreparationDemand { workspaceId: string; files: readonly string[] }
export interface DesignPreparationDeps {
  snapshot(workspaceId: string): DesignWorkspaceSnapshotWire | undefined;
  publish(workspaceId: string, snapshot: DesignWorkspaceSnapshotWire): void;
  canPrepare(workspaceId: string): boolean;
  /** Remaining camera-gesture quiet time. Each batch republishes the whole
   * page, so a new batch waits for the camera to rest; work already sent to
   * the engine is never cancelled. Defaults to the shared background lane. */
  quietMs?(): number;
  prepare(workspaceId: string, directoryId: string, revision: string, files: readonly string[], lintFiles?: readonly string[]): Promise<{
    frames: DesignWorkspaceSnapshotWire["frames"]; errors: Array<{ file: string; message: string }>; catalogRevision: string;
    lint?: { checkedFiles: string[]; violations: DesignWorkspaceSnapshotWire["lint"]["violations"] };
  }>;
  /** Which prepared frames the engine would prepare the same again; null when it can't say. */
  confirm?(workspaceId: string, directoryId: string, revision: string, frames: ReadonlyArray<{ file: string; key: string }>): Promise<DesignFramesConfirmation | null>;
}

/** Rows the renderer's runtime audits own; source lint never replaces them. */
export const RUNTIME_AUDIT_RULE_IDS: ReadonlySet<string> = new Set([
  "contrast",
  "overflow",
  "spacing-scale",
  "audit-limit",
  "layer-tree-limit",
]);

/** A read without runtime audit rows for a frame (a navigation read carries
 * none) keeps the confirmed ones while that frame's source is unchanged: the
 * mounted runtime reports an unchanged audit only once, so they would not
 * return. */
export function withConfirmedRuntimeAudits(previous: DesignWorkspaceSnapshotWire | undefined,
  next: DesignWorkspaceSnapshotWire): DesignWorkspaceSnapshotWire {
  if (!previous || previous.directoryId !== next.directoryId || previous.lint.workspacePath !== next.lint.workspacePath) return next;
  const before = new Map(previous.frames.map(frame => [frame.file, frame.sourceVersion]));
  const unchanged = new Set(next.frames.filter(frame => before.get(frame.file) === frame.sourceVersion).map(frame => frame.file));
  const audited = new Set(next.lint.violations.filter(row => RUNTIME_AUDIT_RULE_IDS.has(row.ruleId)).map(row => row.file));
  const carried = previous.lint.violations.filter(row =>
    RUNTIME_AUDIT_RULE_IDS.has(row.ruleId) && unchanged.has(row.file) && !audited.has(row.file));
  return carried.length ? { ...next, lint: { ...next.lint, violations: [...next.lint.violations, ...carried] } } : next;
}

/** `linted` files take `rows` as their source lint rows; their runtime
 * audit rows and every other file's rows stay. */
export function withSourceLintRows(lint: DesignWorkspaceSnapshotWire["lint"], linted: ReadonlySet<string>,
  rows: DesignWorkspaceSnapshotWire["lint"]["violations"]): DesignWorkspaceSnapshotWire["lint"] {
  if (!linted.size) return lint;
  return { ...lint, checkedFiles: [...new Set([...lint.checkedFiles, ...linted])],
    violations: [...lint.violations.filter(row => !linted.has(row.file) || RUNTIME_AUDIT_RULE_IDS.has(row.ruleId)),
      ...rows.filter(row => linted.has(row.file) && !RUNTIME_AUDIT_RULE_IDS.has(row.ruleId))] };
}

type PreparationReply = Awaited<ReturnType<DesignPreparationDeps["prepare"]>>;
type Demand = { token: object; input: DesignPreparationDemand; activation: number };
const BATCH_SIZE = 16;
/** At most this many prepared frames wait to be published together, and not
 * longer than this: heavy frames or a distant engine take their time. */
const MAX_PUBLISHED_TOGETHER = 128;
const MAX_HELD_MS = 500;
const MAX_REVALIDATED_FRAMES = 256;

/** Whether a prepared frame is the one its catalog entry describes. */
function describes(description: FrameDescription | undefined, frame: DesignWorkspaceSnapshotWire["frames"][number]): boolean {
  return !!description && (["frameId", "pageId", "title", "x", "y", "width", "height", "z"] as const)
    .every(key => description[key] === frame[key]) && (description.kind ?? "frame") === (frame.kind ?? "frame");
}

/** Demanded frames that were prepared in `held` and that `next` still shows,
 * with what the engine compares them by. */
function confirmableFrames(held: DesignWorkspaceSnapshotWire, next: DesignWorkspaceSnapshotWire, demand: Demand): Array<{ file: string; key: string }> {
  const prepared = new Set(held.preparation?.current);
  const frames = new Map(held.frames.map(frame => [frame.file, frame]));
  const shown = new Set(next.frames);
  const descriptions = new Map(next.preparation!.descriptions.map(frame => [frame.file, frame]));
  return pendingFiles(next, demand).flatMap(file => {
    const frame = frames.get(file);
    return frame && shown.has(frame) && prepared.has(file) && describes(descriptions.get(file), frame)
      ? [{ file, key: designPreparedFrameKey(frame) }] : [];
  });
}

/** `lintInputs` is missing when they moved between two requests. */
type Confirmation = Pick<DesignFramesConfirmation, "confirmed"> & Partial<DesignFramesConfirmation>;

/** Confirmed frames are prepared again as they are. Lint also reads files their
 * identity does not cover (other stylesheets, legacy components, a main's
 * options): unless those are the ones of the last confirmation, rows stay only
 * until the background lint replaces them. */
function applyConfirmedFrames(held: DesignWorkspaceSnapshotWire, next: DesignWorkspaceSnapshotWire,
  { confirmed, lintInputs }: Confirmation): DesignWorkspaceSnapshotWire {
  const checked = new Set(held.lint.checkedFiles);
  const waiting = new Set(held.preparation?.lintPending);
  const inputs = lintInputs && JSON.stringify([lintInputs, next.styleSources ?? [], next.styleSourceErrors ?? []]);
  const current = inputs !== undefined && inputs === held.preparation?.lintInputs;
  const lintPending = confirmed.filter(file => !current || waiting.has(file) || !checked.has(file));
  return { ...next, lint: withSourceLintRows(next.lint, new Set(confirmed.filter(file => checked.has(file))), held.lint.violations),
    preparation: { ...next.preparation!, current: [...new Set([...next.preparation!.current, ...confirmed])],
      ...(inputs ? { lintInputs: inputs } : {}), ...(lintPending.length ? { lintPending } : {}) } };
}

/** Only engine results for this exact catalog become prepared generations. */
function assertPreparedReply(preparation: NonNullable<DesignWorkspaceSnapshotWire["preparation"]>, files: readonly string[], result: PreparationReply): void {
  if (result.catalogRevision !== preparation.revision ||
    result.frames.length + result.errors.length !== files.length ||
    new Set([...result.frames, ...result.errors].map(frame => frame.file)).size !== files.length ||
    [...result.frames, ...result.errors].some(frame => !files.includes(frame.file)))
    throw new Error("Incomplete Design preparation response.");
  const descriptions = new Map(preparation.descriptions.map(frame => [frame.file, frame]));
  if (result.frames.some(frame => !describes(descriptions.get(frame.file), frame)))
    throw new Error("Design preparation belongs to different metadata.");
}

function applyPreparedFrames(snapshot: DesignWorkspaceSnapshotWire, result: PreparationReply, requested: ReadonlySet<string>): DesignWorkspaceSnapshotWire {
  const preparation = snapshot.preparation!;
  const frames = result.frames.filter(frame => requested.has(frame.file));
  const byFile = new Map(snapshot.frames.map(frame => [frame.file, frame]));
  for (const frame of frames) byFile.set(frame.file, frame);
  const preparedFiles = new Set(frames.map(frame => frame.file));
  const linted = new Set(result.lint?.checkedFiles.filter(file => preparedFiles.has(file)));
  const lint = withSourceLintRows(snapshot.lint, linted, result.lint?.violations ?? []);
  // An engine without prepare-lint returns no rows; asking again would not
  // produce any, so a prepared frame always leaves the relint set.
  const relint = preparation.relint?.filter(file => !preparedFiles.has(file));
  return { ...snapshot, lint,
    frames: preparation.descriptions.flatMap(frame => byFile.get(frame.file) ?? []),
    preparation: { ...preparation, current: [...new Set([...preparation.current, ...frames.map(frame => frame.file)])],
      errors: { ...preparation.errors, ...Object.fromEntries(result.errors.filter(frame => requested.has(frame.file)).map(frame => [frame.file, frame.message])) },
      ...(relint ? { relint } : {}) },
  };
}

function withoutFiles(reply: PreparationReply, files: ReadonlySet<string>): PreparationReply {
  if (!files.size) return reply;
  const keeps = (row: { file: string }) => !files.has(row.file);
  return { ...reply, frames: reply.frames.filter(keeps), errors: reply.errors.filter(keeps), ...(reply.lint ? { lint: {
    checkedFiles: reply.lint.checkedFiles.filter(file => !files.has(file)), violations: reply.lint.violations.filter(keeps) } } : {}) };
}

function joinReplies(left: PreparationReply, right: PreparationReply): PreparationReply {
  const lint = left.lint && right.lint ? { checkedFiles: [...left.lint.checkedFiles, ...right.lint.checkedFiles],
    violations: [...left.lint.violations, ...right.lint.violations] } : left.lint ?? right.lint;
  return { catalogRevision: right.catalogRevision, frames: [...left.frames, ...right.frames], errors: [...left.errors, ...right.errors],
    ...(lint ? { lint } : {}) };
}

function pendingFiles(snapshot: DesignWorkspaceSnapshotWire, demand: Demand): string[] {
  const preparation = snapshot.preparation!;
  const available = new Set(preparation.descriptions.map(frame => frame.file));
  const current = new Set(preparation.current);
  return [...new Set(demand.input.files)].filter(file => available.has(file) && !current.has(file) && !Object.hasOwn(preparation.errors, file));
}

/** One bounded preparation lane, latest demand only. A retired reply cannot
 * publish over a watcher, mutation response, page or directory replacement.
 * Every publication re-renders the whole canvas, so the first batches of a
 * demand are published at once and later ones in growing steps. */
export class DesignFramePreparation {
  private demand: Demand | null = null;
  private activation = 0;
  /** Prepared for this demand and catalog, not yet published. */
  private held: { demand: Demand; epoch: number; directoryId: string; reply: PreparationReply; since: number } | null = null;
  /** How many prepared frames the next publication waits for. Zero until the
   * first batch the demand asks for is published. */
  private step = 0;
  private sent: readonly string[] = [];
  /** Files that changed after their batch was sent; its reply may predate that. */
  private readonly outdated = new Set<string>();
  private running: Promise<unknown> | null = null;
  private revalidating = 0;
  private preparations = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly deps: DesignPreparationDeps) {}
  usage() { return { running: this.running ? 1 : 0, prepared: this.preparations, demanded: this.demand?.input.files.length ?? 0 }; }
  setDemand(token: object, input: DesignPreparationDemand | null): void {
    if (!input) { if (this.demand?.token === token) this.demand = this.held = null; return; }
    const previous = this.demand?.token === token && this.demand.input.workspaceId === input.workspaceId ? this.demand : null;
    const demand = { token, input, activation: previous ? previous.activation : ++this.activation };
    // Frames that are wanted first now are shown as soon as they are prepared.
    const expected = new Set(previous ? this.nextFiles(previous) : []);
    if (!previous || this.nextFiles(demand).some(file => !expected.has(file))) this.step = 0;
    this.demand = demand;
    this.pump();
  }
  resume(): void { this.pump(); }
  /** Whether the canvas asks for any of these files. */
  demands(workspaceId: string, files: readonly string[]): boolean {
    return this.demanded(workspaceId).some(file => files.includes(file));
  }

  /** The frames the canvas wants prepared now. */
  demanded(workspaceId: string): readonly string[] {
    return this.demand?.input.workspaceId === workspaceId ? this.demand.input.files : [];
  }

  /** The sources of these frames changed: a preparation from before that is
   * not published any more. The caller records the change before it resumes. */
  forget(workspaceId: string, files: readonly string[]): void {
    if (this.demand?.input.workspaceId !== workspaceId) return;
    if (this.running) for (const file of files) this.outdated.add(file);
    if (this.held) this.held = { ...this.held, reply: withoutFiles(this.held.reply, new Set(files)) };
  }

  /** Validate a warm surface before publishing its navigation result. The
   * caller's cache retains its confirmed aggregate throughout the source read.
   * Equal catalog metadata never carries old source authority forward: with
   * `held`, the confirmed snapshot the navigation shares every style input
   * with, the engine says which of its frames still hold, and only the others
   * are prepared. */
  async revalidate(workspaceId: string, navigation: DesignWorkspaceSnapshotWire, isCurrent: () => boolean,
    held?: DesignWorkspaceSnapshotWire): Promise<DesignWorkspaceSnapshotWire> {
    if (!navigation.preparation || !navigation.directoryId) return navigation;
    let next = navigation;
    this.revalidating++;
    try {
      const demanded = this.demand;
      if (held && demanded?.input.workspaceId === workspaceId) {
        const answer = await this.confirm(workspaceId, held, next, demanded, () => isCurrent() && this.owns(demanded));
        if (!isCurrent()) return navigation;
        if (answer.confirmed.length && this.owns(demanded)) next = applyConfirmedFrames(held, next, answer);
      }
      // The normal document bound caps work even if demand changes constantly.
      for (let attempted = 0; attempted < MAX_REVALIDATED_FRAMES;) {
        const demand = this.demand;
        if (!isCurrent() || demand?.input.workspaceId !== workspaceId) return next;
        const files = pendingFiles(next, demand).slice(0, Math.min(BATCH_SIZE, MAX_REVALIDATED_FRAMES - attempted));
        if (!files.length) break;
        let result: PreparationReply | null;
        try {
          result = await this.prepare(workspaceId, next, files, () => isCurrent() && this.owns(demand));
        } catch (error) {
          // A failed retired read has no more authority than a successful one.
          // Keep current failures actionable, but let a new visit/selection
          // validate its own source instead of inheriting the old error.
          if (isCurrent() && this.owns(demand) && files.some(file => this.demand!.input.files.includes(file))) throw error;
          result = null;
        }
        attempted += files.length;
        if (!isCurrent()) return navigation;
        if (!this.owns(demand)) {
          // A returning A has a new activation, even with the same token and
          // catalog. Its source read cannot adopt the retired visit's reply.
          next = navigation;
          continue;
        }
        if (result) {
          next = applyPreparedFrames(next, result, new Set(this.demand!.input.files));
          this.preparations += result.frames.length;
        }
      }
      return next;
    } finally { this.revalidating--; this.pump(); }
  }

  private owns(demand: Demand): boolean {
    return this.demand?.token === demand.token && this.demand.activation === demand.activation;
  }

  private async prepare(workspaceId: string, snapshot: DesignWorkspaceSnapshotWire, files: readonly string[], current: () => boolean): Promise<PreparationReply | null> {
    const relint = new Set(snapshot.preparation!.relint);
    const checked = new Set(snapshot.lint.checkedFiles);
    const lintFiles = files.filter(file => relint.has(file) || !checked.has(file));
    return this.inLane(current, async () => {
      this.sent = files;
      this.outdated.clear();
      const reply = await (lintFiles.length
        ? this.deps.prepare(workspaceId, snapshot.directoryId!, snapshot.preparation!.revision, files, lintFiles)
        : this.deps.prepare(workspaceId, snapshot.directoryId!, snapshot.preparation!.revision, files));
      assertPreparedReply(snapshot.preparation!, files, reply);
      return withoutFiles(reply, this.outdated);
    });
  }

  /** The held frames the engine confirms. A page one batch covers is prepared
   * directly, and a request that fails confirms no more. */
  private async confirm(workspaceId: string, held: DesignWorkspaceSnapshotWire, next: DesignWorkspaceSnapshotWire, demand: Demand,
    current: () => boolean): Promise<Confirmation> {
    const { confirm } = this.deps;
    const frames = confirm ? confirmableFrames(held, next, demand) : [];
    const confirmed: string[] = [];
    const inputs = new Set<string>();
    if (!confirm || frames.length <= BATCH_SIZE) return { confirmed };
    try {
      for (let start = 0; start < frames.length; start += DESIGN_FRAMES_CONFIRM_LIMIT) {
        const answer = await this.inLane(current, () => confirm(workspaceId, next.directoryId!, next.preparation!.revision,
          frames.slice(start, start + DESIGN_FRAMES_CONFIRM_LIMIT)));
        if (!answer) break;
        confirmed.push(...answer.confirmed);
        inputs.add(answer.lintInputs);
      }
    } catch { /* These frames are prepared instead. */ }
    return { confirmed, lintInputs: inputs.size === 1 ? [...inputs][0] : undefined };
  }

  /** Revalidation shares the cold-preparation lane. A retired waiter cannot
   * begin another engine read, including after an A → B → A round trip. */
  private async inLane<T>(current: () => boolean, run: () => Promise<T>): Promise<T | null> {
    while (this.running) await this.running.catch(() => {});
    if (!current()) return null;
    const running = run();
    this.running = running;
    try { return await running; }
    finally {
      if (this.running === running) { this.running = null; this.sent = []; }
    }
  }

  /** The demand's next batch, without what is prepared or on its way. */
  private nextFiles(demand: Demand, snapshot = this.deps.snapshot(demand.input.workspaceId)): string[] {
    if (!snapshot?.preparation) return [];
    const known = new Set([...this.sent, ...(this.held ? [...this.held.reply.frames, ...this.held.reply.errors].map(frame => frame.file) : [])]);
    return pendingFiles(snapshot, demand).filter(file => !known.has(file)).slice(0, BATCH_SIZE);
  }

  private wake(ms: number): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.pump(); }, ms);
  }

  private pump(): void {
    const demand = this.demand;
    if (this.revalidating || !demand || !this.deps.canPrepare(demand.input.workspaceId)) return;
    // On a 1,000-frame page every publication re-renders the whole canvas;
    // starting batches mid-pan turned each into a dropped display frame.
    const quiet = this.deps.quietMs?.() ?? designBackgroundWork.quietRemainingMs();
    if (quiet > 0) return this.wake(quiet);
    const { workspaceId } = demand.input;
    const snapshot = this.deps.snapshot(workspaceId);
    const preparation = snapshot?.preparation;
    if (!snapshot?.directoryId || !preparation) return;
    if (this.held && (this.held.epoch !== preparation.epoch || this.held.directoryId !== snapshot.directoryId || !this.owns(this.held.demand))) {
      this.held = null;
      this.step = 0;
    }
    const files = this.running ? [] : this.nextFiles(demand, snapshot);
    // The engine prepares the next batch while the canvas renders this step.
    if (files.length) this.send(demand, snapshot, files);
    if (!this.held) return;
    const { reply, since } = this.held;
    const full = reply.frames.length + reply.errors.length >= this.step;
    const wait = since + MAX_HELD_MS - Date.now();
    if (this.running && !full && wait > 0) return this.wake(wait);
    if (!this.running) this.step = 0;
    else if (files.length && full) this.step = this.step ? Math.min(this.step * 2, MAX_PUBLISHED_TOGETHER) : BATCH_SIZE;
    this.held = null;
    const requested = new Set(demand.input.files);
    this.preparations += reply.frames.filter(frame => requested.has(frame.file)).length;
    this.deps.publish(workspaceId, applyPreparedFrames(snapshot, reply, requested));
  }

  private send(demand: Demand, snapshot: DesignWorkspaceSnapshotWire, files: readonly string[]): void {
    const { workspaceId } = demand.input;
    const { epoch, revision } = snapshot.preparation!;
    void this.prepare(workspaceId, snapshot, files, () => this.owns(demand) && this.deps.canPrepare(workspaceId))
      .catch((error: unknown): PreparationReply => withoutFiles({ catalogRevision: revision, frames: [],
        errors: files.map(file => ({ file, message: error instanceof Error ? error.message : "Could not prepare this frame." })) }, this.outdated))
      .then(reply => {
        const current = this.deps.snapshot(workspaceId);
        if (!reply || current?.preparation?.epoch !== epoch || current.directoryId !== snapshot.directoryId ||
          !this.deps.canPrepare(workspaceId) || !this.owns(demand)) {
          this.step = 0;
          return;
        }
        this.held = { demand, epoch, directoryId: snapshot.directoryId!, since: this.held?.since ?? Date.now(),
          reply: this.held ? joinReplies(this.held.reply, reply) : reply };
      }).finally(() => { this.pump(); });
  }
}
