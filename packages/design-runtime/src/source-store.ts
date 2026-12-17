import { createHash } from "node:crypto";
import { DESIGN_LIMITS, type DesignSourceRequest, type DesignSource } from "@zeros/protocol/cloud-design";
import { parseDesignManifest } from "./manifest";
import { registeredFrameSource } from "./canvas-file";

export interface DesignFileHost {
  read(path: string): Promise<string>;
  replace(path: string, expected: string, content: string): Promise<boolean>;
}

/** Only registered HTML frames in the current directory format are eligible.
 * The client cannot select a file path or create a missing document. */
async function resolveFrame(host: DesignFileHost, target: DesignSourceRequest["params"]) {
  const { directory, directoryId, frameId } = target;
  const manifest = parseDesignManifest(await host.read(`${directory}/meta/design.toml`));
  if (manifest?.version !== 3 || manifest.id !== directoryId) throw new Error("Unregistered Design directory.");
  const canvas = await host.read(`${directory}/meta/${manifest.canvas}`);
  return `${directory}/${registeredFrameSource(canvas, frameId)}`;
}

export class DesignSourceConflict extends Error {}

/** Serialize edits across all connections for this host. The filesystem adapter
 * also checks expected content at publication against edits outside Design. */
export class DesignSourceStore {
  private writes = Promise.resolve();

  run(host: DesignFileHost, request: DesignSourceRequest, live: () => boolean): Promise<DesignSource> {
    if (request.op === "design.source.read") return this.access(host, request, live);
    const next = this.writes.then(() => this.access(host, request, live));
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  private async access(host: DesignFileHost, request: DesignSourceRequest, live: () => boolean): Promise<DesignSource> {
    if (!live()) throw new Error("Design session ended.");
    const target = request.params;
    const path = await resolveFrame(host, target);
    const source = await host.read(path);
    if (source.length > DESIGN_LIMITS.source || source.includes("\0")) throw new Error("Invalid Design source.");
    const identity = JSON.stringify([target.workspaceId, target.repository, target.directoryId, target.frameId, path]);
    const snapshot = (text: string) => ({ source: text, revision: createHash("sha256").update(identity).update(text).digest("hex") });
    const current = snapshot(source);
    if (request.op === "design.source.read") return current;
    if (request.params.expectedRevision !== current.revision || await resolveFrame(host, target) !== path) throw new DesignSourceConflict();
    if (!live()) throw new Error("Design session ended.");
    if (source !== request.params.source && !await host.replace(path, source, request.params.source)) throw new DesignSourceConflict();
    return snapshot(request.params.source);
  }
}
