import { createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from "node:crypto";

/** Compact Ed25519 grants. The private key stays in control-plane configuration;
 * only public SPKI keys are installed in the VM's root-owned trust file. */
export class CloudV2WorkerSigner {
  readonly publicKeys: string[];
  private readonly key: KeyObject;
  constructor(current: string, previous?: string) {
    const read = (value: string) => {
      try {
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 16_384) throw new Error();
        const bytes = Buffer.from(value, "base64");
        if (bytes.toString("base64") !== value) throw new Error();
        try {
          const key = createPrivateKey({ key: bytes, type: "pkcs8", format: "der" });
          if (key.asymmetricKeyType !== "ed25519") throw new Error();
          return key;
        } finally { bytes.fill(0); }
      } catch { throw new Error("Invalid worker signing key"); }
    };
    this.key = read(current);
    this.publicKeys = [this.key, ...(previous ? [read(previous)] : [])]
      .map(key => createPublicKey(key).export({ type: "spki", format: "pem" }).toString());
  }
  mint(workspaceId: string, bootId: string): string {
    if (![workspaceId, bootId].every(value => /^[a-f0-9-]{36}$/i.test(value))) throw new Error("Invalid worker grant identity");
    const iat = Math.floor(Date.now() / 1000);
    const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat, exp: iat + 60, jti: randomUUID() })).toString("base64url")}`;
    return `${body}.${sign(null, Buffer.from(body), this.key).toString("base64url")}`;
  }

  /** `repository` (sync-repositories-v1): a sync grant for one repository of a workspace of several, signed as its
   * `repo` claim; the worker serves only its own repository with exactly that position, id and folder. */
  mintSync(workspaceId: string, bootId: string, userId: string, deviceId: string, iat: number, contextId?: string, scope: "sync" | "terminal" | "read" | "design" = "sync",
    life?: number, repository?: { position: number; repositoryId: string; folder: string }): string {
    if (![workspaceId, bootId, userId, deviceId, ...(contextId === undefined ? [] : [contextId])]
      .every(value => /^[a-f0-9-]{36}$/i.test(value)) || !Number.isSafeInteger(iat) || iat < 0)
      throw new Error("Invalid sync grant identity");
    // direct-grant-life-v1: only a terminal, read or Design grant, for a boot that advertised it, names its socket's life.
    if (scope === "design" && contextId !== undefined) throw new Error("Invalid Design grant");
    if (life !== undefined && (scope === "sync" || !Number.isSafeInteger(life) || life < 60 || life > 300)) throw new Error("Invalid grant life");
    if (repository && (scope !== "sync" || !Number.isSafeInteger(repository.position) || repository.position < 0 || repository.position > 9
      || !/^[1-9][0-9]{0,15}$/.test(repository.repositoryId) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.folder)
      || [".", "..", ".git"].includes(repository.folder))) throw new Error("Invalid sync grant repository");
    // The socket deadline uses this observation time; signing after a wait
    // must not extend the authority that the database actually checked.
    const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat, exp: iat + 60,
      jti: randomUUID(), scope, sub: userId, dev: deviceId, ...(contextId ? { ctx: contextId } : {}), ...(life !== undefined ? { life } : {}),
      ...(repository ? { repo: { pos: repository.position, id: repository.repositoryId, folder: repository.folder } } : {}) })).toString("base64url")}`;
    return `${body}.${sign(null, Buffer.from(body), this.key).toString("base64url")}`;
  }

  /** file-link-v1: the single-use grant of one link client (scope "link"), sent in its `link-open` frame on a
   * connection opened with a control grant. It names the link, the role, the creator (sub), the access epoch the pass
   * checked, the SHA-256 of the link's ordered paths and, for a workspace of several repositories, the repository. */
  mintLink(workspaceId: string, bootId: string, claims: { userId: string; linkId: string; role: "source" | "destination";
    accessEpoch: string; pathsSha256: string; repository?: { position: number; repositoryId: string; folder: string } | null }): string {
    const { userId, linkId, role, accessEpoch, pathsSha256, repository } = claims;
    if (![workspaceId, bootId, userId, linkId].every(value => /^[a-f0-9-]{36}$/i.test(value)) || !["source", "destination"].includes(role)
      || !/^(0|[1-9][0-9]{0,19})$/.test(accessEpoch) || !/^[a-f0-9]{64}$/.test(pathsSha256)) throw new Error("Invalid link grant identity");
    if (repository && (!Number.isSafeInteger(repository.position) || repository.position < 0 || repository.position > 9
      || !/^[1-9][0-9]{0,15}$/.test(repository.repositoryId) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.folder)
      || [".", "..", ".git"].includes(repository.folder))) throw new Error("Invalid link grant repository");
    const iat = Math.floor(Date.now() / 1000);
    const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat, exp: iat + 60, jti: randomUUID(),
      scope: "link", sub: userId, link: linkId, role, epoch: accessEpoch, paths: pathsSha256,
      ...(repository ? { repo: { pos: repository.position, id: repository.repositoryId, folder: repository.folder } } : {}) })).toString("base64url")}`;
    return `${body}.${sign(null, Buffer.from(body), this.key).toString("base64url")}`;
  }
}
