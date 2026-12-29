import { Refusal } from "@zeros/protocol/drive/names";
import type { Account, Organization, Share } from "./organization";
import type { Storage } from "./storage";

const day = 86400000;
type State = { account: Account; recount?: number; report?: number; history: number };
export class NeedSpace {
  constructor(
    readonly need: number,
    readonly edit: boolean,
  ) {}
}

// A ceiling is deliberately memory-only. After eviction the room counts its
// persisted heads and must obtain a new ceiling before growing again.
export class Quota {
  private state?: State;
  private share?: Share;
  private used?: number;
  private asked = false;
  private reduced = false;
  constructor(
    private storage: DurableObjectStorage,
    private organizations: DurableObjectNamespace<Organization>,
  ) {
    this.state = storage.kv.get<State>("account");
  }
  get next() {
    return Math.min(this.state?.report ?? Infinity, this.state?.recount ?? Infinity);
  }
  get history() {
    return this.state?.history ?? Number.MAX_SAFE_INTEGER;
  }
  private persist() {
    this.storage.kv.put("account", this.state);
  }
  open({ drive, org, revision, limit }: Account, now: number) {
    if (this.state && this.state.account.org !== org) throw Error("Drive organization changed");
    if (this.state && this.state.account.revision >= revision) return;
    if (this.state?.account.limit !== limit) this.share = undefined;
    this.state = {
      recount: now + day,
      history: limit === null ? Number.MAX_SAFE_INTEGER : Math.floor(limit / 4),
      ...this.state,
      account: { drive, org, revision, limit },
    };
    this.persist();
  }
  start(store: Storage) {
    this.used ??= store.liveBytes();
    this.asked = false;
  }
  charge(delta: number, create: boolean, text: boolean) {
    const next = this.used! + delta;
    const edit = !create && text;
    const cap = this.share && (edit ? this.share.maximum : this.share.normal);
    if ((create || delta > 0) && (cap === undefined || next > cap || (create && !delta && next === cap))) {
      if (!this.asked) throw new NeedSpace(Math.max(next, this.used! + 1), edit);
      throw new Refusal("full", "Organization storage is full.");
    }
    if (delta < 0) this.reduced = true;
    this.used = next;
  }
  async reserve({ need, edit }: NeedSpace) {
    const s = this.state!;
    this.share = undefined;
    this.asked = true;
    this.share = await this.organizations.getByName(s.account.org).reserve(s.account, this.used!, need, edit);
    s.history = this.share.history;
  }
  changed(now: number) {
    const state = this.state!;
    if (!state.report) {
      state.recount ??= now + day;
      state.report = now + 60000;
      this.persist();
    }
  }
  get returning() {
    return this.reduced;
  }
  async settle(store: Storage, now: number) {
    const s = this.state;
    if (!s || (!this.reduced && this.next > now)) return;
    const previous = this.used;
    const recount = (s.recount ?? Infinity) <= now;
    if (recount || this.used === undefined) this.used = store.liveBytes();
    const corrected = recount && previous !== undefined && previous !== this.used;
    this.share = undefined;
    const result = await this.organizations
      .getByName(s.account.org)
      .reserve(s.account, this.used!, 0, false, corrected);
    this.reduced = false;
    s.history = result.history;
    if (recount) delete s.recount;
    delete s.report;
    this.persist();
  }
}
