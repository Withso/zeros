// release.yml: the notarize job runs `--record` on the finished files, the publish job
// runs `--publish <notes file>` with that record in RELEASE_FILES (production-release.ts).
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CHANNELS, PromotionError, releaseSource, requireCheck } from "./contracts";
import { command, jsonClient, type Command } from "./io";
import { publishRelease, RecordedFiles, recordFiles } from "./production-release";

const RELEASES = `query($owner:String!,$name:String!,$after:String) { repository(owner:$owner,name:$name) {
  releases(first:100,after:$after) { nodes { databaseId tagName } pageInfo { hasNextPage endCursor } } } }`;
const Page = z.object({ data: z.object({ repository: z.object({ releases: z.object({
  nodes: z.array(z.object({ databaseId: z.number().int().positive(), tagName: z.string() })),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }) }) });

export async function productionReleaseMain(args = process.argv.slice(2), env = process.env, options: { directory?: string; fetch?: typeof fetch; command?: Command } = {}) {
  const [mode, notesFile] = args, directory = options.directory ?? "release";
  requireCheck(mode === "--record" && args.length === 1 || mode === "--publish" && args.length === 2, "Usage: production-release-cli.ts --record | --publish <notes file>");
  const source = releaseSource(env), version = source.branch.slice("release/".length);
  requireCheck(source.channel === "production", "Only Production releases are published this way");
  requireCheck(env.GITHUB_WORKFLOW_REF === `${source.repository}/.github/workflows/release.yml@refs/heads/${source.branch}`, "Only release.yml publishes a Production release");
  if (mode === "--record") {
    const files = await recordFiles(version, directory);
    requireCheck(env.GITHUB_OUTPUT, "The recorded files need a job output");
    await appendFile(env.GITHUB_OUTPUT, `files=${JSON.stringify(files)}\n`);
    for (const [name, digest] of Object.entries(files)) console.log(`${digest}  ${name}`);
    return;
  }
  let files: unknown = null;
  try { files = JSON.parse(env.RELEASE_FILES ?? ""); } catch { /* refused below */ }
  const recorded = RecordedFiles.safeParse(files);
  requireCheck(recorded.success && Object.keys(recorded.data).length, "The notarize job's recorded files are missing or invalid");
  const json = jsonClient(options.fetch), api = `https://api.github.com/repos/${source.repository}`;
  const headers = { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  // REST lists every release with its whole notes, which outgrows a bounded read.
  const releases = async (tag: string) => {
    const [owner, name] = source.repository.split("/"), ids: number[] = [];
    for (let after: string | null = null, page = 0; page < 20; page++) {
      const body: string = JSON.stringify({ query: RELEASES, variables: { owner, name, after } });
      const found = Page.safeParse(await json("https://api.github.com/graphql", { method: "POST", headers, body }));
      requireCheck(found.success, "GitHub's releases couldn't be read");
      const { nodes, pageInfo } = found.data.data.repository.releases;
      ids.push(...nodes.filter(row => row.tagName === tag).map(row => row.databaseId));
      if (!pageInfo.hasNextPage) return ids;
      after = pageInfo.endCursor;
    }
    requireCheck(false, "GitHub lists more releases than this can read");
  };
  const gh = (list: string[]) => (options.command ?? command)("gh", list, { env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN } });
  const result = await publishRelease({ ...source, version, directory, files: recorded.data, notesFile: notesFile! }, {
    releases, read: path => json(`${api}${path}`, { headers, cache: "no-store" }),
    remove: id => gh(["api", "--method", "DELETE", `repos/${source.repository}/releases/${id}`]),
    publish: (id, body) => json(`${api}/releases/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) }, false),
    gh, identity: () => json(`${CHANNELS.production.api}/v1/release-identity`, { cache: "no-store" }),
  });
  console.log(`Zeros v${version} is ${result} at ${source.sourceSha}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void productionReleaseMain().catch(error => {
  console.error(`::error::${error instanceof PromotionError ? error.message : "Publishing the Production release failed; run the failed job again"}`);
  process.exitCode = 1;
});
