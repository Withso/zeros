import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const version = "2.4.4";
const url = `https://raw.githubusercontent.com/anomalyco/opencode/v${version}/packages/core/src/models-dev/snapshot.txt`;
const readSnapshot = async () => {
  if (process.argv[2]) return readFile(process.argv[2], "utf8");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Provider snapshot returned ${response.status}`);
  return response.text();
};
const snapshot = await readSnapshot();
if (createHash("sha256").update(snapshot).digest("hex") !== "84218d33aacf0f589e872e5854b55f2b27b7a9da71bc7b1ff3bc64023f5f612f") {
  throw new Error("Unexpected OpenCode provider snapshot");
}

// These built-in 2.4.4 integrations replace the snapshot's environment variables.
const nativeKeys = new Map([
  ["github-copilot", { key: "COPILOT_GITHUB_TOKEN" }],
  ["google-vertex", { key: "GOOGLE_VERTEX_API_KEY", name: "Google Vertex (Express Mode)" }],
]);
// The OpenAI subscription entries are merged into OpenAI at runtime. SAP also needs a deployment endpoint.
const nativeSetup = new Set(["openai-codex", "openai-chatgpt", "sap-ai-core"]);
const credentialName = /^[A-Z0-9][A-Z0-9_]*_(API_KEY|TOKEN|KEY|PAT)$/;
const usableChat = model => model.type === "chat" && model.status !== "deprecated" &&
  model.modalities.input.includes("text") && model.modalities.output.includes("text");

const groups = new Map();
for (const { id, env, name, models } of Object.values(JSON.parse(snapshot))) {
  if (nativeSetup.has(id) || !Object.values(models).some(usableChat)) continue;
  const override = nativeKeys.get(id);
  const key = override?.key ?? (env.every(value => credentialName.test(value)) ? env[0] : undefined);
  if (!key) continue;
  const names = groups.get(key) ?? new Set();
  names.add(override?.name ?? name);
  groups.set(key, names);
}
const popular = [
  "OPENCODE_API_KEY", "OPENAI_API_KEY", "COPILOT_GITHUB_TOKEN", "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY", "AI_GATEWAY_API_KEY", "OPENROUTER_API_KEY",
];
const providers = [...groups].map(([id, names]) => ({
  id,
  label: id === "OPENCODE_API_KEY" ? "OpenCode Go / OpenCode Zen" : [...names].sort().join(" / "),
  ...(popular.includes(id) && { popular: true }),
})).sort((a, b) => {
  if (a.popular && b.popular) return popular.indexOf(a.id) - popular.indexOf(b.id);
  return Number(Boolean(b.popular)) - Number(Boolean(a.popular)) || a.label.localeCompare(b.label, "en");
});
await writeFile(new URL("../packages/protocol/src/generated/opencode-providers.json", import.meta.url),
  JSON.stringify({ source: `OpenCode ${version}`, providers }, null, 2) + "\n");
