import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { DIRECT_GRANT_LIFE } from "@zeros/protocol/workspace-sync";
import { fileLinkFoldersDigestInput, fileLinkPathsDigestInput, type FileLinkRole } from "@zeros/protocol/cloud-v2-file-links";

export const WORKER_AUTH_FILE = "/opt/zeros/worker-auth.json";
const SKEW_SECONDS = 30;
/** A `life` claim shorter than this would close the socket within its own skew allowance. */
const MIN_LIFE_SECONDS = 60;
/** sync-repositories-v1: the one repository of a workspace of several that a sync grant names. */
export type SyncRepositoryClaim = { position: number; repositoryId: string; folder: string };
/** file-link-v1: what a verified link grant binds. `epoch` is the workspace's access epoch when the control plane signed it. */
export type FileLinkGrant = { userId: string; linkId: string; role: FileLinkRole; epoch: bigint; repository?: SyncRepositoryClaim };
const LINK_KEYS = "aud,boot,epoch,exp,iat,iss,jti,link,paths,role,scope,sub";
type Options = { workspaceId: string; bootId: string; publicKeys: readonly string[]; now?: () => number; capacity?: number };

/** A replay entry lives through the allowed expiry skew. At capacity we refuse
 * new grants rather than evict an entry whose signature could still be used. */
export class WorkerTokenVerifier {
  private readonly keys: KeyObject[];
  private readonly used = new Map<string, number>();
  constructor(private readonly options: Options) {
    if (!options.publicKeys.length || options.publicKeys.length > 4) throw new Error("Invalid worker verification keys.");
    this.keys = options.publicKeys.map(pem => {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid worker verification keys.");
      return key;
    });
  }

  /** A control-plane grant: exactly today's six claims. */
  accept(token: unknown): boolean { return this.verify(token)?.scope === "control"; }

  /** Order 3: a single-use grant for one Mac's sync socket: the control claims
   * plus scope "sync", the user (sub) and the device (dev). */
  acceptSync(token: unknown): { sub: string; dev: string; iat: number; ctx?: string; repository?: SyncRepositoryClaim } | null {
    const result = this.verify(token);
    return result?.scope === "sync" ? { sub: result.sub!, dev: result.dev!, iat: result.iat, ...(result.ctx ? { ctx: result.ctx } : {}),
      ...(result.repository ? { repository: result.repository } : {}) } : null;
  }

  /** direct-terminals-v1: the sync grant's claims with scope "terminal"; it opens only the terminal path. */
  acceptTerminal(token: unknown): { sub: string; dev: string; iat: number; ctx?: string; life?: number } | null {
    const result = this.verify(token);
    return result?.scope === "terminal" ? { sub: result.sub!, dev: result.dev!, iat: result.iat, ...(result.ctx ? { ctx: result.ctx } : {}),
      ...(result.life ? { life: result.life } : {}) } : null;
  }

  /** direct-reads-v1: the terminal grant's claims with scope "read", and never a client handle (activated workspaces
   * keep their reads on the relay); it opens only the read path. */
  acceptRead(token: unknown): { sub: string; dev: string; iat: number; life?: number } | null {
    const result = this.verify(token);
    return result?.scope === "read" && result.ctx === undefined ? { sub: result.sub!, dev: result.dev!, iat: result.iat,
      ...(result.life ? { life: result.life } : {}) } : null;
  }

  acceptDesign(token: unknown): { sub: string; dev: string; iat: number; life?: number } | null {
    const result = this.verify(token);
    return result?.scope === "design" && result.ctx === undefined ? { sub: result.sub!, dev: result.dev!, iat: result.iat,
      ...(result.life ? { life: result.life } : {}) } : null;
  }

  /** file-link-v1: a single-use grant for one link client (scope "link"), valid only with exactly the paths, or the
   * folders, whose digest it names. They are compared as the control plane digests them: sorted by their UTF-8 bytes. */
  acceptLink(token: unknown, names: { paths: readonly string[] } | { folders: readonly string[] }): FileLinkGrant | null {
    const result = this.verify(token);
    if (result?.scope !== "link" || !result.link) return null;
    const input = "paths" in names ? fileLinkPathsDigestInput(names.paths) : fileLinkFoldersDigestInput(names.folders);
    if (createHash("sha256").update(input).digest("hex") !== result.link.paths) return null;
    return { userId: result.sub!, linkId: result.link.id, role: result.link.role, epoch: result.link.epoch,
      ...(result.repository ? { repository: result.repository } : {}) };
  }

  private verify(token: unknown): { scope: "control" | "sync" | "terminal" | "read" | "design" | "link"; iat: number; sub?: string; dev?: string; ctx?: string; life?: number;
    repository?: SyncRepositoryClaim; link?: { id: string; role: FileLinkRole; epoch: bigint; paths: string } } | null {
    if (typeof token !== "string" || token.length > 4096) return null;
    const parts = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token);
    if (!parts) return null;
    try {
      const payload = Buffer.from(parts[1]!, "base64url"), signature = Buffer.from(parts[2]!, "base64url");
      if (payload.toString("base64url") !== parts[1] || signature.toString("base64url") !== parts[2] || signature.length !== 64) return null;
      if (!this.keys.some(key => verify(null, Buffer.from(`v1.${parts[1]}`), key, signature))) return null;
      const claims = JSON.parse(payload.toString("utf8"));
      if (!claims || typeof claims !== "object") return null;
      // direct-grant-life-v1: a terminal, read or Design grant may name its socket's life in seconds.
      const life: unknown = claims.life;
      // sync-repositories-v1: a sync grant may name one repository of a workspace of several.
      const repo: unknown = claims.repo;
      const keys = Object.keys(claims).filter(key => key !== "life" && key !== "repo").sort().join(",");
      // sync-context-v1 (team sharing 3A): an activated workspace's grant also names its client handle, ctx.
      const scoped = keys === "aud,boot,ctx,dev,exp,iat,iss,jti,scope,sub";
      const sync = scoped || keys === "aud,boot,dev,exp,iat,iss,jti,scope,sub";
      const link = keys === LINK_KEYS;
      if (keys !== "aud,boot,exp,iat,iss,jti" && !sync && !link) return null;
      const { iss, aud, boot, iat, exp, jti } = claims;
      if (iss !== "zeros-cp" || aud !== this.options.workspaceId || boot !== this.options.bootId ||
          !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat < 0 || exp <= iat || exp - iat > 60 ||
          typeof jti !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(jti)) return null;
      if (sync && ((claims.scope !== "sync" && claims.scope !== "design" && claims.scope !== "terminal" && claims.scope !== "read") || typeof claims.sub !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)
        || typeof claims.dev !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.dev))) return null;
      if (life !== undefined && (!sync || (claims.scope !== "terminal" && claims.scope !== "read" && claims.scope !== "design") || !Number.isSafeInteger(life)
        || (life as number) < MIN_LIFE_SECONDS || (life as number) > DIRECT_GRANT_LIFE.lifeSeconds)) return null;
      if (link && (claims.scope !== "link" || typeof claims.sub !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)
        || typeof claims.link !== "string" || !UUID.test(claims.link) || (claims.role !== "source" && claims.role !== "destination")
        || typeof claims.epoch !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(claims.epoch)
        || typeof claims.paths !== "string" || !/^[a-f0-9]{64}$/.test(claims.paths) || life !== undefined)) return null;
      const repository = repo === undefined ? undefined : repositoryClaim(repo);
      if (repo !== undefined && (!(sync && claims.scope === "sync") && !link || !repository)) return null;
      if (scoped && (typeof claims.ctx !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(claims.ctx))) return null;
      const now = Math.floor((this.options.now?.() ?? Date.now()) / 1000);
      if (iat > now + SKEW_SECONDS || exp < now - SKEW_SECONDS) return null;
      for (const [id, expires] of this.used) if (expires < now) this.used.delete(id);
      if (this.used.has(jti) || this.used.size >= (this.options.capacity ?? 4096)) return null;
      this.used.set(jti, exp + SKEW_SECONDS);
      if (link) return { scope: "link", iat, sub: claims.sub, link: { id: claims.link.toLowerCase(), role: claims.role, epoch: BigInt(claims.epoch), paths: claims.paths },
        ...(repository ? { repository } : {}) };
      return sync ? { scope: claims.scope as "sync" | "terminal" | "read" | "design", iat, sub: claims.sub, dev: claims.dev.toLowerCase(), ...(scoped ? { ctx: claims.ctx } : {}),
        ...(life !== undefined ? { life: life as number } : {}), ...(repository ? { repository } : {}) } : { scope: "control", iat };
    } catch { return null; }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A `repo` claim exactly as the control plane signs it ({ pos, id, folder }), or undefined. */
function repositoryClaim(value: unknown): SyncRepositoryClaim | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "folder,id,pos") return undefined;
  const { pos, id, folder } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(pos) || (pos as number) < 0 || (pos as number) > 9 || typeof id !== "string" || !/^[1-9][0-9]{0,15}$/.test(id)
    || typeof folder !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(folder) || [".", "..", ".git"].includes(folder)) return undefined;
  return { position: pos as number, repositoryId: id, folder };
}

/** Public keys are not secrets, but only the root-owned runtime installation
 * may replace the trust root. Never follow a user-controlled symlink. */
export async function readWorkerPublicKeys(path = WORKER_AUTH_FILE): Promise<string[]> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== 0 || stat.size > 16_384 || (stat.mode & 0o022)) throw new Error("Invalid worker verification file.");
    const keys: unknown = JSON.parse(await file.readFile("utf8"));
    if (!Array.isArray(keys) || !keys.length || keys.length > 4 || keys.some(key => typeof key !== "string" || key.length > 4096))
      throw new Error("Invalid worker verification file.");
    return keys as string[];
  } finally { await file.close(); }
}
