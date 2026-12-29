import { Refusal } from "@zeros/protocol/drive/names";
import type { Account, Organization, Share } from "./organization";
import type { Storage, Sweep } from "./storage";

const day = 86400000;
type State = { account: Account; recount?: number; report?: number };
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
  private barrier?: { revision: number; blocked: boolean };
  private refused?: { until: number; ordinary: number; grace: number };
  private reduced = false;
  constructor(
    private storage: DurableObjectStorage,
    private organizations: DurableObjectNamespace<Organization>,
  ) {
    this.barrier = storage.kv.get("barrier");
    this.state = storage.kv.get<State>("account");
  }
  forget(org: string) {
    const account = this.state?.account;
    if (!account || account.org !== org) return false;
    this.share = undefined;
    this.barrier = { blocked: false, revision: Math.max(this.barrier?.revision ?? 0, account.revision) };
    this.storage.kv.put("barrier", this.barrier);
    this.storage.kv.delete("account");
    this.state = undefined;
    return true;
  }
  denied(revision: number) {
    return !!this.barrier && (this.barrier.blocked || revision <= this.barrier.revision);
  }
  fence(org: string, revision: number) {
    if (
      (this.state && (org !== this.state.account.org || this.state.account.revision > revision)) ||
      (this.barrier && this.barrier.revision > revision)
    )
      return false;
    this.barrier = { revision, blocked: true };
    this.storage.kv.put("barrier", this.barrier);
    this.share = undefined;
    this.reduced = false;
    return true;
  }
  async transition(store: Storage, binned: boolean) {
    const s = this.state;
    if (s) {
      this.used = store.liveBytes();
      const ok = await this.organizations
        .getByName(s.account.org)
        .transition(s.account, this.barrier!.revision, binned, this.used);
      if (!ok) return false;
      delete s.report;
      if (!binned) s.recount = Date.now() + day;
      this.persist();
    }
    if (!binned) {
      this.barrier!.blocked = false;
      this.storage.kv.put("barrier", this.barrier);
    }
    return true;
  }
  get drive() {
    return this.state?.account.drive;
  }
  get next() {
    if (this.barrier?.blocked) return Infinity;
    return Math.min(this.state?.report ?? Infinity, this.state?.recount ?? Infinity);
  }
  async collect(store: Storage, now: number, cursor?: Sweep) {
    const result = this.storage.transactionSync(() => store.collect(now, cursor, undefined, Number.MAX_SAFE_INTEGER));
    const s = this.state,
      page = result.measured;
    if (!s || s.account.limit === null || this.barrier?.blocked || !page) return result;
    const limit = await this.organizations
      .getByName(s.account.org)
      .historyBudget(s.account.drive, page.retained ?? page.total);
    return { next: result.next, cursor: store.trimPlan(page, limit) };
  }
  private persist() {
    this.storage.kv.put("account", this.state);
  }
  open({ drive, org, revision, limit }: Account, now: number) {
    if (this.state && this.state.account.org !== org) throw Error("Drive organization changed");
    if (this.state && this.state.account.revision >= revision) return;
    if (this.state?.account.limit !== limit) this.share = undefined;
    this.refused = undefined;
    this.state = {
      recount: now + day,
      // Forward the new revision even when the Drive stays read-only after restoration.
      report: now + 60000,
      ...this.state,
      account: { drive, org, revision, limit },
    };
    this.persist();
  }
  start(store: Storage) {
    this.used ??= store.liveBytes();
  }
  held = 0;
  check(delta: number, create: boolean, text: boolean, credit = 0) {
    const next = this.used! + delta + this.held - credit;
    const edit = !create && text;
    const cap = this.share && (edit ? this.share.maximum : this.share.normal);
    if ((create || delta > 0) && (cap === undefined || next > cap || (create && !delta && next === cap))) {
      const need = Math.max(next, this.used! + this.held - credit + 1);
      if (
        !this.refused ||
        Date.now() >= this.refused.until ||
        need <= (edit ? this.refused.grace : this.refused.ordinary)
      )
        throw new NeedSpace(need, edit);
      throw new Refusal("full", "Organization storage is full.");
    }
  }
  charge(delta: number) {
    if (delta < 0) {
      this.reduced = true;
      this.refused = undefined;
    }
    this.used! += delta;
  }
  async reserve({ need, edit }: NeedSpace) {
    const s = this.state!;
    this.share = undefined;

    this.share = await this.organizations
      .getByName(s.account.org)
      .reserve(s.account, this.used!, need, edit, false, undefined, this.held);
    this.refused =
      this.share.available === undefined ? undefined : { ...this.share.available, until: Date.now() + 3000 };
  }
  changed(now: number) {
    const state = this.state!;
    if (!state.report) {
      state.recount ??= now + day;
      state.report = now + 60000;
      this.persist();
    }
  }
  release(now: number) {
    if (!this.state) return;
    this.state.report = now;
    this.refused = undefined;
    this.persist();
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
    await this.organizations
      .getByName(s.account.org)
      .reserve(s.account, this.used!, 0, false, corrected, undefined, this.held);
    this.reduced = false;

    if (recount) delete s.recount;
    delete s.report;
    this.persist();
  }
}
