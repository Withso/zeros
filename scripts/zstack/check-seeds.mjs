import { fileURLToPath } from "node:url";
import { readEvalCases, validateEvalCases } from "./evals.mjs";
import { applySeed, parseReplayCheck } from "./replay.mjs";
import { gitRead, sourceBytes } from "./source.mjs";

export async function checkSeeds(cwd, value = readEvalCases(cwd)) {
  const problems = validateEvalCases(value);
  if (problems.length) return problems;
  const files = gitRead(["ls-files", "-z"], cwd).toString("utf8").split("\0");
  const seeds = value.cases.filter(entry => entry.kind === "seeded");
  if (!seeds.length) return ["No planted bugs remain."];
  for (const entry of seeds) {
    let problem = "missing or invalid mutation";
    try {
      const definition = await sourceBytes(cwd, `agents/zstack/evals/seeds/${entry.id}.json`);
      if (!definition || definition.bytes.length > 64 * 1024) throw new Error();
      const seed = JSON.parse(definition.bytes.toString("utf8"));
      problem = "source file missing or text does not occur exactly once";
      const source = await sourceBytes(cwd, seed.file);
      if (!source) throw new Error();
      applySeed(source.bytes.toString("utf8"), seed);
      problem = "test missing or unsupported check";
      const { tests, argv } = parseReplayCheck(entry.check, files);
      const sources = await Promise.all(tests.map(file => sourceBytes(cwd, file)));
      if (sources.some(file => !file)) throw new Error();
      const filter = argv.findIndex(arg => arg === "-t" || arg === "--testNamePattern");
      if (filter >= 0) {
        const title = argv[filter + 1].split(".*")[0];
        if (!title || !sources.some(file => file.bytes.includes(title))) throw new Error();
      }
    } catch {
      problems.push(`${entry.id} (${problem}) — renew this case or remove it if the code and test are gone for good.`);
    }
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = await checkSeeds(process.cwd());
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
