import type { AdvertisedModel } from "@zeros/protocol/agent-events";

/** Local one-shot inventories are shared only within an exact credential,
 * workspace and executable identity. A failed refresh leaves the old result
 * available for a subsequent retry. */
export class AcpModelInventory {
  private entries = new Map<
    string,
    {
      models?: AdvertisedModel[];
      expires: number;
      flight?: Promise<AdvertisedModel[]>;
    }
  >();

  read(key: string, refresh: boolean, load: () => Promise<AdvertisedModel[]>) {
    const entry = this.entries.get(key) ?? { expires: 0 };
    if (entry.flight) return entry.flight;
    if (!refresh && entry.models && entry.expires > Date.now())
      return Promise.resolve(entry.models);
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > 64)
      this.entries.delete(this.entries.keys().next().value!);
    entry.flight = load()
      .then((models) => {
        entry.models = models;
        entry.expires = Date.now() + 3_600_000;
        return models;
      })
      .finally(() => {
        delete entry.flight;
      });
    return entry.flight;
  }
}
