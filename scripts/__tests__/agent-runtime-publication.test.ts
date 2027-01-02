import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DAY, LIMITS, SCAN_SOURCE_IDS } from "../agent-runtime/config.mjs";
import {
  bootstrapTracking,
  loadTracking,
  publishHealth,
  publishPrReport,
  publishTracking,
} from "../agent-runtime/publish.mjs";
import {
  BODY_END,
  BODY_START,
  renderDashboard,
  renderDigest,
  updateOwnedDashboard,
} from "../agent-runtime/report.mjs";
import {
  decodeState,
  addProposalEvent,
  dueEvents,
  encodeState,
  healthFindings,
  initialState,
  reduceObservations,
  STATE_MARKER,
} from "../agent-runtime/state.mjs";
import { collectPublic } from "../agent-runtime/sources.mjs";
import { collectDelivery } from "../agent-runtime/delivery.mjs";

const now = "2026-10-12T12:00:00.000Z";
function freshSources(at: string) {
  const source = {
    firstSeenAt: at,
    observedAt: at,
    status: "complete",
    failures: 0,
    incident: false,
  };
  return Object.fromEntries(SCAN_SOURCE_IDS.map((id) => [id, { ...source }]));
}

function fakeGitHub() {
  const state = initialState(now);
  const comments: any[] = [
    {
      id: 7,
      body: encodeState(state),
      created_at: now,
      issue_url: "https://api.github.com/repos/Withso/zeros/issues/42",
      user: { login: "github-actions[bot]", type: "Bot" },
    },
  ];
  let issue: any = {
    number: 42,
    state: "open",
    body: renderDashboard(state, 7),
  };
  let pr: any = {
    number: 42,
    state: "open",
    head: { sha: "a".repeat(40), repo: { full_name: "Withso/zeros" } },
  };
  const writes: any[] = [];
  let loseResponse = false;
  const github = {
    async get(path: string) {
      return structuredClone(
        path.startsWith("/issues/comments/")
          ? comments.find((c) => c.id === Number(path.split("/").at(-1)))
          : path.startsWith("/pulls/")
            ? pr
            : issue,
      );
    },
    async pages(path: string) {
      return structuredClone(path.includes("comments") ? comments : [issue]);
    },
    async post(path: string, input: any) {
      writes.push({ path, input });
      const value = { ...comments[0], id: comments.length + 10, ...input };
      comments.push(value);
      if (loseResponse) {
        loseResponse = false;
        throw new Error("response lost");
      }
      return structuredClone(value);
    },
    async patch(path: string, input: any) {
      writes.push({ path, input });
      if (path.startsWith("/issues/comments/"))
        Object.assign(
          comments.find((c) => c.id === Number(path.split("/").at(-1))),
          input,
        );
      else issue = { ...issue, ...input };
      return structuredClone(issue);
    },
  };
  return {
    github,
    state,
    comments,
    writes,
    tracking: {
      issue: structuredClone(issue),
      stateComment: structuredClone(comments[0]),
      state,
      comments: [],
    },
    loseNextResponse: () => {
      loseResponse = true;
    },
    moveHead: () => {
      pr.head.sha = "b".repeat(40);
    },
  };
}

describe("GitHub publication", () => {
  it("saves digests but leaves the publication heartbeat stale on dashboard failure", async () => {
    const fake = fakeGitHub();
    const { github } = fake;
    const blocked = {
      ...github,
      async patch(path: string, input: any) {
        if (path === "/issues/42") throw new Error("dashboard unavailable");
        return github.patch(path, input);
      },
    };
    let state = await publishTracking(github, fake.tracking, fake.state, now);
    addProposalEvent(state, "cursor", "upstream-notes", "new", "Notes", now);
    for (const hours of [4, 8, 12, 16]) {
      const at = new Date(Date.parse(now) + hours * 3600000).toISOString();
      const tracking = await loadTracking(github, 42, at);
      state.scannedAt = at;
      state.sources = freshSources(at);
      await expect(
        publishTracking(blocked, tracking, state, at),
      ).rejects.toThrow("dashboard unavailable");
      state = decodeState(fake.comments[0].body);
      expect(state.scannedAt).toBe(at);
      expect(dueEvents(state)).toHaveLength(0);
      expect(state.publishedAt).toBe(now);
      const findings = healthFindings(state, at);
      expect(findings).toHaveLength(hours < 12 ? 0 : 1);
      if (hours >= 12) expect(findings[0].message).toContain("publication");
    }
    const at = state.scannedAt;
    await publishTracking(
      github,
      await loadTracking(github, 42, at),
      state,
      at,
    );
    expect(decodeState(fake.comments[0].body).publishedAt).toBe(at);
    expect((await github.get("/issues/42")).body).toContain(
      `Last publication: ${at}`,
    );
    expect(fake.comments).toHaveLength(2);
  });
  it("reports a missing registry after a scan, without requiring a Cursor releases feed", async () => {
    const state = initialState(now);
    expect(healthFindings(state, now)).toHaveLength(2);
    const pins = { claude: "1.0.0", codex: "1.0.0", cursor: "1.0.0" };
    const options = {
      now,
      keeperPin: pins.codex,
      fetchImpl: async () => new Response(null, { status: 503 }),
    };
    const offline = { get: async () => Promise.reject(new Error("offline")) };
    const observations = [
      ...(await collectPublic(pins, {}, options)),
      ...(await collectDelivery(offline, state, now)),
    ];
    expect(observations.map((item) => item.id).sort()).toEqual(
      [...SCAN_SOURCE_IDS].sort(),
    );
    const scanned = reduceObservations(state, observations, now);
    scanned.publishedAt = now;
    const errors = () =>
      healthFindings(scanned, now).filter((item) => item.severity === "error");
    expect(errors()).toEqual([]);
    delete scanned.sources["cursor-registry"];
    expect(errors()).toEqual([
      {
        severity: "error",
        message: expect.stringContaining("cursor-registry"),
      },
    ]);
  });
  it("warns immediately and posts once per advisory outage after fourteen days", async () => {
    const fake = fakeGitHub();
    const failure = {
      schema: 1,
      id: "cursor-sdk-notes",
      kind: "notes",
      provider: "cursor",
      status: "incomplete",
      observedAt: now,
      data: {},
      reason: "blocked redirect to moved.example",
    };
    const day = (n: number) =>
      new Date(Date.parse(now) + n * DAY).toISOString();
    const otherSources = (at: string) => {
      const sources = freshSources(at);
      delete sources[failure.id];
      return sources;
    };
    let state = reduceObservations(fake.state, [failure], now);
    for (const n of [0, 13, 15, 16, 50]) {
      const at = day(n);
      state = reduceObservations(state, [{ ...failure, observedAt: at }], at);
      state.publishedAt = at;
      expect(dueEvents(state)).toHaveLength(0);
      Object.assign(state.sources, otherSources(at));
      const findings = healthFindings(state, at);
      expect(findings).toEqual([
        {
          severity: "warning",
          id: failure.id,
          since: now,
          message: expect.stringMatching(
            /cursor-sdk-notes.*2026-10-12.*moved.example/,
          ),
        },
      ]);
      expect(renderDashboard(state, 7)).toContain(findings[0].message);
      if (n === 15) fake.loseNextResponse();
      await publishHealth(fake.github, 42, findings, at);
      expect(fake.writes).toHaveLength(n < 14 ? 0 : 1);
    }
    state = reduceObservations(
      state,
      [
        {
          ...failure,
          observedAt: day(51),
          status: "complete",
          data: { digest: "ok", watches: [] },
        },
      ],
      day(51),
    );
    state.publishedAt = day(51);
    Object.assign(state.sources, otherSources(day(51)));
    expect(healthFindings(state, day(51))).toHaveLength(0);
    state = reduceObservations(
      state,
      [{ ...failure, observedAt: day(52) }],
      day(52),
    );
    state.scannedAt = state.publishedAt = day(66);
    Object.assign(state.sources, otherSources(day(66)));
    await publishHealth(
      fake.github,
      42,
      healthFindings(state, day(66)),
      day(66),
    );
    expect(fake.writes).toHaveLength(2);
  });
  it("reads legacy note incidents as advisory and forgets retired pages", () => {
    const state = initialState(now);
    state.scannedAt = state.publishedAt = now;
    const legacy = {
      kind: "notes",
      status: "incomplete",
      firstSeenAt: now,
      observedAt: now,
      failures: 3,
      incident: true,
      incidentSince: now,
      lastGood: null,
    };
    state.sources = {
      ...freshSources(now),
      "cursor-sdk-notes": legacy,
      "retired-notes": legacy,
    };
    const loaded = decodeState(encodeState(state));
    expect(healthFindings(loaded, now)).toEqual([
      expect.objectContaining({ severity: "warning", id: "cursor-sdk-notes" }),
    ]);
    expect(
      renderDashboard(reduceObservations(loaded, [], now), 7),
    ).not.toContain("retired-notes");
  });
  it("names both missed heartbeats and every stale upgrade source at twelve hours", () => {
    const state = reduceObservations(
      initialState(now),
      ["registry", "releases", "advisory"].map((kind) => ({
        id: kind === "advisory" ? "codex-advisories" : "codex-" + kind,
        provider: "codex",
        schema: 1,
        kind,
        observedAt: now,
        status: "incomplete",
        data: {},
      })),
      now,
    );
    state.publishedAt = now;
    state.sources = {
      ...freshSources("2026-10-12T13:00:00.000Z"),
      ...state.sources,
    };
    expect(healthFindings(state, "2026-10-12T23:59:59.999Z")).toHaveLength(0);
    const findings = healthFindings(state, "2026-10-13T00:00:00.000Z");
    expect(findings).toHaveLength(5);
    expect(findings.every((item: any) => item.severity === "error")).toBe(true);
    for (const name of [
      "collector",
      "publication",
      "codex-registry",
      "codex-releases",
      "codex-advisories",
    ])
      expect(findings.some((item: any) => item.message.includes(name))).toBe(
        true,
      );
  });
  it.each(["broken", "stopped", "warning"])(
    "explains %s state in the watchdog log and summary",
    (mode) => {
      const fake = fakeGitHub();
      const at = new Date().toISOString();
      const state = reduceObservations(
        fake.state,
        [
          {
            schema: 1,
            provider: "cursor",
            kind: "notes",
            id: "cursor-sdk-notes",
            status: "incomplete",
            observedAt: at,
            reason: "HTTP 403",
            data: {},
          },
        ],
        at,
      );
      state.sources = { ...freshSources(at), ...state.sources };
      if (mode === "stopped") state.scannedAt = "2025-01-01T00:00:00.000Z";
      state.publishedAt = at;
      const comment = {
        ...fake.comments[0],
        body: mode === "broken" ? "corrupt" : encodeState(state),
      };
      const preload = `globalThis.fetch = async (url) => Response.json(
      url.endsWith("/issues/42") ? ${JSON.stringify(fake.tracking.issue)} :
      url.endsWith("/issues/comments/7") ? ${JSON.stringify(comment)} : []
    );`;
      const dir = mkdtempSync(join(tmpdir(), "runtime-watchdog-"));
      try {
        const summary = join(dir, "summary");
        const result = spawnSync(
          process.execPath,
          [
            "--import",
            `data:text/javascript,${encodeURIComponent(preload)}`,
            "scripts/agent-runtime/cli.mjs",
            "watchdog",
          ],
          {
            env: {
              GITHUB_ACTIONS: "true",
              GITHUB_SHA: "a".repeat(40),
              GITHUB_REPOSITORY: "Withso/zeros",
              GITHUB_REF: "refs/heads/main",
              GITHUB_RUN_ID: "1",
              GITHUB_RUN_ATTEMPT: "1",
              ZEROS_AGENT_RUNTIME_MODE: "notify",
              ZEROS_AGENT_RUNTIME_TRACKING_ISSUE: "42",
              GITHUB_STEP_SUMMARY: summary,
            },
            encoding: "utf8",
          },
        );
        expect(result.status).toBe(mode === "warning" ? 0 : 1);
        for (const output of [result.stdout, readFileSync(summary, "utf8")]) {
          if (mode === "broken") expect(output).toMatch(/corrupt/);
          else {
            expect(output).toMatch(/cursor-sdk-notes.*HTTP 403/);
            if (mode === "stopped")
              expect(output).toMatch(
                /collector.*12 hours.*Agent runtime radar/,
              );
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("preserves human notes outside the dashboard", () => {
    const original = `human before\n${BODY_START}\nold\n${BODY_END}\nhuman after`;
    expect(
      updateOwnedDashboard(original, `${BODY_START}\nnew\n${BODY_END}`),
    ).toBe(`human before\n${BODY_START}\nnew\n${BODY_END}\nhuman after`);
    expect(() => updateOwnedDashboard("deleted", original)).toThrow();
  });
  it("recovers an ambiguous POST without a duplicate digest", async () => {
    const fake = fakeGitHub();
    const state = reduceObservations(
      fake.state,
      [
        {
          schema: 1,
          id: "cursor-advisories",
          provider: "cursor",
          kind: "advisory",
          status: "complete",
          observedAt: now,
          data: {
            advisories: [
              {
                id: "GHSA-fixture",
                severity: "high",
                summary: "Fixture advisory",
                url: "https://github.com/advisories/GHSA-fixture",
              },
            ],
          },
        },
      ],
      now,
    );
    fake.loseNextResponse();
    const published = await publishTracking(
      fake.github,
      fake.tracking,
      state,
      now,
    );
    expect(dueEvents(published)).toHaveLength(0);
    expect(
      fake.writes.filter((write) => write.path === "/issues/42/comments"),
    ).toHaveLength(1);
    expect(decodeState(fake.comments[0].body).publishedAt).toBe(now);
  });
  it("refuses moved state and human-forged ownership", async () => {
    const fake = fakeGitHub();
    fake.comments[0].user.type = "User";
    await expect(
      publishTracking(fake.github, fake.tracking, fake.state, now),
    ).rejects.toThrow("state moved");
    expect(fake.writes).toHaveLength(0);
  });
  it("reconciles a posted digest after reducing from pre-crash durable state", async () => {
    const fake = fakeGitHub();
    const observation = {
      schema: 1,
      id: "cursor-advisories",
      provider: "cursor",
      kind: "advisory",
      status: "complete",
      observedAt: now,
      data: {
        advisories: [
          {
            id: "GHSA-fixture",
            severity: "high",
            summary: "Fixture",
            url: "https://github.com/advisories/GHSA-fixture",
          },
        ],
      },
    };
    const reduced = reduceObservations(fake.state, [observation], now);
    // The digest POST succeeded, but saving the newly observed events did not.
    fake.comments.push({
      ...fake.comments[0],
      id: 9,
      body: renderDigest(dueEvents(reduced)),
    });
    const published = await publishTracking(
      fake.github,
      fake.tracking,
      reduced,
      now,
    );
    expect(dueEvents(published)).toHaveLength(0);
    expect(
      fake.writes.filter((write) => write.path === "/issues/42/comments"),
    ).toHaveLength(0);
  });
  it("does not publish old qualification results after a newer PR head", async () => {
    const fake = fakeGitHub();
    fake.moveHead();
    expect(
      await publishPrReport(fake.github, 42, { head: "a".repeat(40) }),
    ).toEqual({ status: "stale" });
    expect(fake.writes).toHaveLength(0);
  });
  it("reuses an initialized issue on repeated bootstrap", async () => {
    const fake = fakeGitHub();
    expect((await bootstrapTracking(fake.github, now)).issue.number).toBe(42);
    expect(fake.writes).toHaveLength(0);
  });
  it("reduces and checkpoints a long catch-up without exceeding persistent limits or losing events", async () => {
    const fake = fakeGitHub();
    const input = structuredClone(fake.state);
    for (let index = 0; index < 100; index++)
      addProposalEvent(
        input,
        "codex",
        "release",
        index,
        `Release ${index}: ${"fixture ".repeat(250)}`,
        now,
      );
    expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(
      LIMITS.state,
    );
    expect(() => encodeState(input)).toThrow("checkpoint");
    expect(() =>
      decodeState(
        `${STATE_MARKER}\n\`\`\`json\n${JSON.stringify(input)}\n\`\`\``,
      ),
    ).toThrow("size limit");
    // The CLI reduces public observations and then delivery before publication.
    const reduced = reduceObservations(
      input,
      [
        {
          schema: 1,
          id: "codex-delivery",
          provider: "codex",
          kind: "delivery",
          status: "complete",
          observedAt: now,
          data: { desktop: {}, cloud: { status: "unknown" } },
        },
      ],
      now,
    );
    const published = await publishTracking(
      fake.github,
      fake.tracking,
      reduced,
      now,
    );
    expect(dueEvents(published)).toHaveLength(0);
    expect(Object.keys(published.events).length).toBeGreaterThan(0);
    expect(Object.keys(published.events).length).toBeLessThanOrEqual(24);
    expect(decodeState(fake.comments[0].body)).toEqual(published);
    expect(
      fake.writes.every(
        (write) => Buffer.byteLength(write.input.body) <= LIMITS.comment,
      ),
    ).toBe(true);
    const json = (body: string) =>
      JSON.parse(body.split("```json\n")[1].split("\n```")[0]);
    const index = json(
      fake.comments.find((comment) => comment.id === published.checkpoint).body,
    );
    expect(index.encoding).toBe("base64-json-parts");
    const bytes = index.parts.map((part: any) =>
      Buffer.from(
        json(fake.comments.find((comment) => comment.id === part.comment).body)
          .data,
        "base64",
      ),
    );
    expect(
      Object.keys(JSON.parse(Buffer.concat(bytes).toString("utf8")).events),
    ).toHaveLength(100);
  });
});
