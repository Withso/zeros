import { createHash } from "node:crypto";
import { DESIGN_LIMITS, type DesignSourceRequest, type DesignSource, type DesignLayerRequest } from "@zeros/protocol/cloud-design";
import { parseDesignManifest } from "./manifest";
import { registeredFrameSource } from "./canvas-file";

export interface DesignFileHost {
  read(path: string): Promise<string>;
  reserve?(directory: string): Promise<boolean>;
  rename?(directory: string, name: string): Promise<boolean>;
  create?(path: string, content: string): Promise<boolean>;
  remove?(path: string, expected: string): Promise<boolean>;
  replace(path: string, expected: string, content: string): Promise<boolean>;
}

/** Only registered HTML frames in the current directory format are eligible.
 * The client cannot select a file path or create a missing document. */
async function resolveFrame(host: DesignFileHost, target: DesignSourceRequest["params"] | DesignLayerRequest["params"]) {
  const { directory, directoryId, frameId } = target;
  const manifest = parseDesignManifest(await host.read(`${directory}/meta/design.toml`));
  if (manifest?.version !== 3 || manifest.id !== directoryId) throw new Error("Unregistered Design directory.");
  const canvas = await host.read(`${directory}/meta/${manifest.canvas}`);
  if ("revision" in target && createHash("sha256").update(canvas).digest("hex") !== target.revision)
    throw new DesignSourceConflict();
  return { path: `${directory}/${registeredFrameSource(canvas, frameId)}`, canvas };
}

export class DesignSourceConflict extends Error {}

/** Serialize edits across all connections for this host. The filesystem adapter
 * also checks expected content at publication against edits outside Design. */
export class DesignSourceStore {
  private writes = Promise.resolve();

  run(host: DesignFileHost, request: DesignSourceRequest, live: () => boolean): Promise<DesignSource> {
    return this.access(host, request.params, live, (current, snapshot) => {
      if (request.op === "design.source.read") return { result: current };
      const { source } = request.params;
      return { result: snapshot(source), source };
    });
  }

  protected access<T>(
    host: DesignFileHost,
    target: DesignSourceRequest["params"] | DesignLayerRequest["params"],
    live: () => boolean,
    apply: (current: DesignSource, snapshot: (text: string) => DesignSource, file: string, canvas: string) => { result: T; source?: string } | Promise<{ result: T; source?: string }>,
  ): Promise<T> {
    const run = async () => {
      if (!live()) throw new Error("Design session ended.");
      const { path, canvas } = await resolveFrame(host, target);
      const source = await host.read(path);
      if (!live()) throw new Error("Design session ended.");
      if (source.length > DESIGN_LIMITS.source || source.includes("\0")) throw new Error("Invalid Design source.");
      const identity = JSON.stringify([target.workspaceId, target.repository, target.directoryId, target.frameId, path]);
      const snapshot = (text: string) => ({ source: text, revision: createHash("sha256").update(identity).update(text).digest("hex") });
      const current = snapshot(source);
      if ("expectedRevision" in target && target.expectedRevision !== current.revision) throw new DesignSourceConflict();
      const edit = await apply(current, snapshot, path.slice(target.directory.length + 1), canvas);
      if (edit.source === undefined) return edit.result;
      if (!("expectedRevision" in target) || (await resolveFrame(host, target)).path !== path) throw new DesignSourceConflict();
      if (!live()) throw new Error("Design session ended.");
      if (source !== edit.source && !await host.replace(path, source, edit.source)) throw new DesignSourceConflict();
      return edit.result;
    };
    if (!("expectedRevision" in target)) return run();
    return this.serialize(run);
  }

  protected serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writes.then(run);
    this.writes = next.then(() => {}, () => {});
    return next;
  }
}
