import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { access, release } from "../../apps/android/upload-to-play.mjs";

type Job = {
  if?: string;
  needs?: string | string[];
  uses?: string;
  environment?: string;
  permissions?: Record<string, string>;
  steps: { run?: string; uses?: string; env?: Record<string, string> }[];
};
const workflow = load(
  readFileSync(".github/workflows/android-play.yml", "utf8"),
) as { on: Record<string, unknown>; jobs: Record<string, Job> };
const { checks, build, sign, upload } = workflow.jobs;

it("runs only for main, after the Android checks, inside the protected environment", () => {
  expect(workflow.on).toEqual({
    workflow_dispatch: null,
    push: {
      branches: ["main"],
      paths: ["apps/android/**", "!apps/android/**/*.md"],
    },
  });
  for (const job of [checks, build, sign, upload])
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
  expect(checks.uses).toBe("./.github/workflows/android.yml");
  expect(sign.if).toContain("github.run_attempt == '1'");
  expect(sign.needs).toEqual(["checks", "build"]);
  expect(sign.environment).toBe("android-play");
});

it("gives the upload key only to the signing step, on a machine that builds nothing", () => {
  const { steps, ...job } = sign;
  expect(
    JSON.stringify([{ ...workflow, jobs: {} }, checks, build, job]),
  ).not.toMatch(/secrets/i);
  expect(steps.filter((step) => /secrets/i.test(JSON.stringify(step)))).toEqual(
    [
      expect.objectContaining({
        env: { ANDROID_UPLOAD_KEY: "${{ secrets.ANDROID_UPLOAD_KEY }}" },
        run: expect.not.stringContaining("${{"),
      }),
    ],
  );
  for (const { run, uses } of steps) {
    expect(uses ?? "").not.toMatch(/checkout/);
    expect(run ?? "").not.toMatch(/gradle/i);
    expect(run ?? "").not.toMatch(/\bset\s+-\w*x/);
  }
});

it("lets only the upload ask who it is, on a machine without the upload key", () => {
  expect(upload.needs).toBe("sign");
  expect(upload.environment).toBe("android-play");
  expect(upload.permissions).toEqual({ contents: "read", "id-token": "write" });
  const others = JSON.stringify({
    ...workflow,
    jobs: { checks, build, sign },
  });
  expect(others).not.toContain("id-token");
});

describe("the upload", () => {
  const PROVIDER =
    "projects/1/locations/global/workloadIdentityPools/github/providers/zeros";
  const ACCOUNT = "uploader@example.invalid";
  const EDITS =
    "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/build.zeros.android.alpha/edits";
  type Call = { url: string; method: string; auth?: string; body?: unknown };

  /** Answers in order; a number is a refusal with that status and Google's sentence. */
  function google(...answers: (object | [number, string])[]) {
    const calls: Call[] = [];
    vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const isText = typeof init.body === "string";
      calls.push({
        url: String(url),
        method: init.method ?? "GET",
        auth: headers.authorization,
        body: isText ? JSON.parse(init.body as string) : init.body,
      });
      const answer = answers.shift();
      return Array.isArray(answer)
        ? Response.json(
            { error: { message: answer[1] } },
            { status: answer[0] },
          )
        : Response.json(answer);
    });
    return calls;
  }

  afterEach(() => vi.unstubAllGlobals());

  const upload = [
    { id: "7" },
    { versionCode: 1005 },
    { tracks: [{ track: "production" }, { track: "internal" }] },
  ];

  it("trades the job's identity for a short access to Google Play alone", async () => {
    const calls = google(
      { value: "job" },
      { access_token: "federated" },
      { accessToken: "play" },
    );
    const env = {
      PLAY_IDENTITY_PROVIDER: PROVIDER,
      PLAY_SERVICE_ACCOUNT: ACCOUNT,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://job.example.invalid/token?v=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "ask",
    };
    expect(await access(env)).toBe("play");
    expect(calls[0].url).toBe(
      `https://job.example.invalid/token?v=1&audience=${encodeURIComponent(`https://iam.googleapis.com/${PROVIDER}`)}`,
    );
    expect(calls[0].auth).toBe("Bearer ask");
    expect(calls[1].body).toMatchObject({
      audience: `//iam.googleapis.com/${PROVIDER}`,
      subjectToken: "job",
    });
    expect(calls[2]).toMatchObject({
      auth: "Bearer federated",
      body: {
        scope: ["https://www.googleapis.com/auth/androidpublisher"],
        lifetime: "600s",
      },
    });
    await expect(access({})).rejects.toThrow("PLAY_IDENTITY_PROVIDER");
  });

  it("releases to internal testing and never cancels a review", async () => {
    const calls = google(...upload, {}, {});
    const bundle = Buffer.from("bundle");
    expect(await release(bundle, "play")).toEqual({
      versionCode: 1005,
      status: "completed",
    });
    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${EDITS}`,
      `POST ${EDITS.replace("com/", "com/upload/")}/7/bundles?uploadType=media`,
      `GET ${EDITS}/7/tracks`,
      `PUT ${EDITS}/7/tracks/internal`,
      `POST ${EDITS}/7:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`,
    ]);
    expect(calls[1].body).toBe(bundle);
    expect(calls[3].body).toEqual({
      track: "internal",
      releases: [{ versionCodes: ["1005"], status: "completed" }],
    });
    expect(new Set(calls.map((call) => call.auth))).toEqual(
      new Set(["Bearer play"]),
    );
  });

  it("leaves a draft while Google lets the new app have only drafts", async () => {
    const refusal: [number, string] = [
      400,
      "Only releases with status draft may be created on draft app.",
    ];
    const calls = google(...upload, {}, refusal, {}, {});
    expect(await release(Buffer.from("bundle"), "play")).toEqual({
      versionCode: 1005,
      status: "draft",
    });
    expect(calls[5].body).toMatchObject({ releases: [{ status: "draft" }] });
  });

  it("stops at any other refusal with Google's own sentence", async () => {
    google([403, "The caller does not have permission"]);
    await expect(release(Buffer.from("bundle"), "play")).rejects.toThrow(
      "(403): The caller does not have permission",
    );
    const calls = google(...upload, {}, [
      400,
      "You already have changes in review.",
    ]);
    await expect(release(Buffer.from("bundle"), "play")).rejects.toThrow(
      "changes in review",
    );
    expect(calls).toHaveLength(5);
  });

  it("touches no other track when internal testing is not there yet", async () => {
    const calls = google(
      { id: "7" },
      { versionCode: 1005 },
      { tracks: [{ track: "production" }] },
    );
    await expect(release(Buffer.from("bundle"), "play")).rejects.toThrow(
      "upload the first bundle",
    );
    expect(calls).toHaveLength(3);
  });
});
