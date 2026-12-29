import { driveExamples, type ExampleStore } from "@zeros/protocol/drive/examples";
import { Storage, content, type Sweep } from "../src/storage";
import type { Operation } from "@zeros/protocol/drive/rules";

export async function example(sql: SqlStorage, name: string) {
  let storage = new Storage(sql),
    now = 0;
  const pins = new Map<string, string>();
  function apply(op: Operation, bytes = new Uint8Array() as Uint8Array) {
    const result = storage.apply(op, bytes, now);
    storage.flush();
    return result;
  }
  const drive = "test";
  const adapter: ExampleStore = {
    save: (path, data, base, writer, saveId, mode) =>
      apply({ operation: "save", path, content: content(data), base, writer, drive, saveId, mode }, data),
    add: (path, data, writer, saveId) =>
      apply({ operation: "add", path, content: content(data), writer, drive, saveId }, data),
    delete: (file, base, writer, saveId) => apply({ operation: "delete", file, base, writer, drive, saveId }),
    restore: (id, writer, saveId) => apply({ operation: "restore", id, writer, drive, saveId }),
    read: (id) => storage.read(id),
    list: (bin) => storage.list(bin),
    history: (file) => storage.history(file),
    advance: (ms) => {
      now += ms;
    },
    pin: (key, id) => {
      pins.set(key, id);
    },
    cleanup: () => {
      let cursor: Sweep | undefined;
      do {
        cursor = storage.collect(now, cursor, new Set(pins.values())).cursor;
      } while (cursor);
      let offset = "";
      do {
        offset = storage.collectReceipts(now, offset).offset;
      } while (offset);
    },
    restart: () => {
      storage = new Storage(sql);
    },
    close: () => {},
  };
  let run: (() => Promise<void>) | undefined;
  driveExamples(
    (title, fn) => {
      if (title === name) run = fn;
    },
    () => adapter,
  );
  if (!run) throw Error("unknown example");
  await run();
}
