import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const PROTOCOL = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
const COPIES = { "contract.ts": "automations.ts", "schedule.ts": "automation-schedule.ts", "words.ts": "automation-words.ts" } as const;
/** The copy names its neighbours as they are called here, with the extension that Node needs. */
const copied = (source: string) => Object.entries(COPIES).reduce((text, [here, there]) =>
  text.replaceAll(`from "./${there.slice(0, -3)}"`, `from "./${here.slice(0, -3)}.js"`), source);

/** After a change there: `npx vitest run src/automations/contract.test.ts -u` writes them again. */
it.each(Object.entries(COPIES))("%s is packages/protocol/src/%s", (here, there) =>
  expect(`// A copy of packages/protocol/src/${there}, held by contract.test.ts: the control plane deploys without @zeros/protocol.\n${copied(readFileSync(new URL(there, PROTOCOL), "utf8"))}`)
    .toMatchFileSnapshot(`./${here}`));
