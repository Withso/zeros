import { expect, it, vi } from "vitest";

const at = vi.hoisted(() => ({ enrolled: vi.fn(), detail: vi.fn() }));
vi.mock("../enrollment-cli", () => ({ enrollmentOf: at.enrolled }));
vi.mock("../enrollment", () => ({ MachineAdministration: class { constructor(readonly account: unknown, readonly machineId: string) {} detail() { return at.detail(this.machineId); } } }));
import { enrolledName } from "../enrolled-name";

type Account = NonNullable<NonNullable<Parameters<typeof enrolledName>[1]>["account"]>;
const signedIn = vi.fn((async (_args, _deps, work) => work!({} as never)) as Account);

it("asks Zeros with the sign-in that is saved here, and never for a phrase", async () => {
  at.enrolled.mockResolvedValue({ machineId: "machine" });
  at.detail.mockImplementation(async (id: string) => ({ machine: { name: `org-host of ${id}` } }));
  expect(await enrolledName("/profile", { place: "alpha", account: signedIn })).toBe("org-host of machine");
  const [args, deps, , options] = signedIn.mock.calls[0]!;
  expect([args, options]).toEqual([["whoami", "--preview", "alpha"], { storedKeys: true }]);
  await expect(deps!.secret!("CLI unlock phrase: ")).rejects.toThrow();
});

it("knows none without an enrolment, a place, a sign-in, a name that fits, or an answer in time", async () => {
  const ask = (more: Parameters<typeof enrolledName>[1]) => enrolledName("/profile", { place: "alpha", account: signedIn, ...more });
  expect(await ask({ place: undefined })).toBeUndefined();
  expect(await ask({ account: async () => 1 })).toBeUndefined();
  expect(await ask({ account: async () => { throw new Error("offline"); } })).toBeUndefined();
  expect(await ask({ account: () => new Promise(() => {}), waitMs: 5 })).toBeUndefined();
  at.detail.mockResolvedValueOnce({ machine: { name: "" } });
  expect(await ask({})).toBeUndefined();
  at.enrolled.mockResolvedValueOnce(null);
  expect(await ask({})).toBeUndefined();
  at.enrolled.mockRejectedValueOnce(new Error("no host"));
  expect(await ask({})).toBeUndefined();
});
