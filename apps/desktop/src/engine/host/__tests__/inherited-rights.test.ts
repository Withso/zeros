import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { withoutInheritedRights } from "../inherited-rights";

const argv = ["/usr/bin/node", "zeros.cjs"], all = { uid: 1000, has: () => true, exists: () => true };

it("gives up what an ordinary account was handed, and changes nothing where there is nothing to give up", () => {
  expect(withoutInheritedRights(argv, all)).toEqual(["/usr/bin/setpriv", "--inh-caps=-all", "--ambient-caps=-all", "--", ...argv]);
  for (const other of [{ has: () => false }, { uid: 0 }, { exists: () => false }]) expect(withoutInheritedRights(argv, { ...all, ...other })).toEqual(argv);
});

it.runIf(process.platform === "linux" && process.getuid?.() !== 0)("leaves a program started so without any right", () => {
  const [file, ...args] = withoutInheritedRights(["/usr/bin/cat", "/proc/self/status"]);
  expect(execFileSync(file!, args, { encoding: "utf8" })).toMatch(/CapPrm:\s*0+\nCapEff:\s*0+\n[\s\S]*CapAmb:\s*0+\n/);
});
