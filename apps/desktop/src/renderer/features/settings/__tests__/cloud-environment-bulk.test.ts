import { describe, expect, it } from "vitest";
import { localVariableChoices, parseEnvironmentLines } from "../cloud-environment-bulk";

describe("pasted variable lines", () => {
  it("reads dotenv-style lines as separate variables", () => {
    expect(parseEnvironmentLines([
      "# Service keys", "export OPENAI_API_KEY=sk-test", "", "STRIPE_KEY = 'pk_live_x'",
      "GREETING=\"hello\\nworld\"", "DATABASE_URL=postgres://db/app # primary", "EMPTY=",
    ].join("\r\n"))).toEqual({
      OPENAI_API_KEY: "sk-test", STRIPE_KEY: "pk_live_x", GREETING: "hello\nworld", DATABASE_URL: "postgres://db/app", EMPTY: "",
    });
  });

  it("keeps a multi-line value whole, and needs at least two assignments", () => {
    expect(parseEnvironmentLines("-----BEGIN KEY-----\nabc\n-----END KEY-----")).toBeNull();
    expect(parseEnvironmentLines("A=1\nnot an assignment")).toBeNull();
    expect(parseEnvironmentLines("A=1\n\n# only one")).toBeNull();
    expect(parseEnvironmentLines("A=1\nA=2")).toEqual({ A: "2" });
  });
});

describe("Local variables offered for the cloud", () => {
  it("lists names with notes, unticking ones in the cloud or pointing at this Mac", () => {
    const local = (name: string, flags: { tooLarge?: true; pointsToThisMac?: true } = {}) =>
      ({ name, tooLarge: flags.tooLarge ?? false, pointsToThisMac: flags.pointsToThisMac ?? false });
    const choices = localVariableChoices([
      local("STRIPE_KEY"), local("APP_API_KEY"), local("OPENAI_API_KEY"), local("DATABASE_URL", { pointsToThisMac: true }),
      local("SENTRY_DSN"), local("PATH"), local("HUGE", { tooLarge: true }), local("not-a-name"),
    ], new Set(["SENTRY_DSN"]));
    expect(choices).toEqual([
      { name: "APP_API_KEY", note: null, selectable: true, checked: true },
      { name: "DATABASE_URL", note: "localhost", selectable: true, checked: false },
      { name: "HUGE", note: "too-large", selectable: false, checked: false },
      // Provider credentials are the cloud's own.
      { name: "OPENAI_API_KEY", note: "reserved", selectable: false, checked: false },
      { name: "PATH", note: "reserved", selectable: false, checked: false },
      { name: "SENTRY_DSN", note: "cloud", selectable: true, checked: false },
      { name: "STRIPE_KEY", note: null, selectable: true, checked: true },
    ]);
  });
});
