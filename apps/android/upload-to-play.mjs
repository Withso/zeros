#!/usr/bin/env node
// Puts one signed bundle on Google Play's internal testing track, and on no other.
//
// Usage, in a GitHub job with `id-token: write`: node upload-to-play.mjs <bundle.aab>
//   PLAY_IDENTITY_PROVIDER  projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>
//   PLAY_SERVICE_ACCOUNT    the address that may release Zeros Alpha to testing tracks
//
// No key is stored: GitHub says which job this is, and Google answers with an access that lasts ten minutes.

import { readFile, appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const PACKAGE = "build.zeros.android.alpha";
const PLAY = "https://androidpublisher.googleapis.com";
const APP = `androidpublisher/v3/applications/${PACKAGE}/edits`;

class Refused extends Error {}

async function call(url, { step, timeout = 60_000, ...request }) {
  const response = await fetch(url, {
    ...request,
    signal: AbortSignal.timeout(timeout),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok) return body;
  // Google's own sentence says what to do. It never holds the access.
  const reason =
    body.error?.message ?? body.error_description ?? "no reason given";
  throw new Refused(`${step} was refused (${response.status}): ${reason}`);
}

const json = (body, headers = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

export async function access(env) {
  const { PLAY_IDENTITY_PROVIDER: provider, PLAY_SERVICE_ACCOUNT: account } =
    env;
  if (!provider || !account)
    throw new Error(
      "PLAY_IDENTITY_PROVIDER and PLAY_SERVICE_ACCOUNT are missing in the environment android-play",
    );
  const job = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  job.searchParams.set("audience", `https://iam.googleapis.com/${provider}`);
  const identity = await call(job, {
    step: "The job's identity",
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const federated = await call("https://sts.googleapis.com/v1/token", {
    step: "The sign-in at Google Cloud",
    ...json({
      audience: `//iam.googleapis.com/${provider}`,
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      subjectToken: identity.value,
    }),
  });
  const { accessToken } = await call(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(account)}:generateAccessToken`,
    {
      step: "The access for Google Play",
      ...json(
        {
          scope: ["https://www.googleapis.com/auth/androidpublisher"],
          lifetime: "600s",
        },
        { authorization: `Bearer ${federated.access_token}` },
      ),
    },
  );
  return accessToken;
}

/** The build that testers get, or that waits as a draft while Google doesn't let this app release by itself yet. */
export async function release(bundle, accessToken) {
  const authorization = `Bearer ${accessToken}`;
  const { id } = await call(`${PLAY}/${APP}`, {
    step: "The change",
    ...json({}, { authorization }),
  });
  const { versionCode } = await call(
    `${PLAY}/upload/${APP}/${id}/bundles?uploadType=media`,
    {
      step: "The bundle",
      timeout: 300_000,
      method: "POST",
      headers: { authorization, "content-type": "application/octet-stream" },
      body: bundle,
    },
  );
  // Google's guide names the track "qa", its answers "internal".
  const { tracks = [] } = await call(`${PLAY}/${APP}/${id}/tracks`, {
    step: "The list of tracks",
    headers: { authorization },
  });
  const track = tracks
    .map((it) => it.track)
    .find((name) => name === "internal" || name === "qa");
  if (!track)
    throw new Error(
      "Internal testing has no release yet: upload the first bundle in the Play Console",
    );

  const publish = async (status) => {
    await call(`${PLAY}/${APP}/${id}/tracks/${track}`, {
      step: "The release",
      ...json(
        { track, releases: [{ versionCodes: [String(versionCode)], status }] },
        { authorization },
      ),
      method: "PUT",
    });
    // Without this an upload would cancel a review that is under way.
    await call(
      `${PLAY}/${APP}/${id}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`,
      {
        step: "The upload",
        method: "POST",
        headers: { authorization },
      },
    );
    return { versionCode, status };
  };
  try {
    return await publish("completed");
  } catch (error) {
    if (!(error instanceof Refused && /draft app/i.test(error.message)))
      throw error;
    return publish("draft");
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const bundle = await readFile(process.argv[2]);
    const { versionCode, status } = await release(
      bundle,
      await access(process.env),
    );
    const line =
      status === "completed"
        ? `Build ${versionCode} is on internal testing.`
        : `Build ${versionCode} waits as a draft: open Internal testing in the Play Console and roll it out. ` +
          "Google releases by itself once the app is set up there and was reviewed.";
    console.log(status === "completed" ? line : `::warning::${line}`);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  } catch (error) {
    console.log(`::error::${error.message.replaceAll(/\s+/g, " ")}`);
    process.exitCode = 1;
  }
}
