import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const webRoot = new URL("../", import.meta.url);
const repoRoot = new URL("../../", webRoot);
const read = (path, root = webRoot) => readFile(new URL(path, root), "utf8");

// Zeros Internal's Railway web service passes exactly these, and health-checks /healthz.
const RAILWAY_VARIABLES = ["CONTROL_PLANE_URL", "ZEROS_PREVIEW_LEASE", "APP_ORIGIN", "AUTH_PROVIDER"];

test("the preview container serves Pages with the dev scripts' compatibility date", async () => {
  const manifest = JSON.parse(await read("package.json"));
  const [devDate] = manifest.scripts.dev.match(/--compatibility-date=\S+/);
  assert.match(manifest.scripts["dev:app"], new RegExp(devDate));
  const serve = await read("scripts/preview-serve.sh");
  assert.match(serve, new RegExp(`${devDate}\\b`));
  assert.match(serve, /wrangler pages dev dist/);
  assert.match(serve, /--ip 0\.0\.0\.0/);
  assert.match(serve, /--port "\$\{PORT:-8080\}"/);
});

test("the preview container forwards exactly the Railway variables to Functions", async () => {
  const serve = await read("scripts/preview-serve.sh");
  const [, names] = serve.match(/for name in ([A-Z_ ]+); do/);
  assert.deepEqual(names.trim().split(/\s+/), RAILWAY_VARIABLES);
  assert.match(serve, /--binding "\$name=\$value"/);
});

test("the preview image bakes in no runtime value and keeps wrangler quiet", async () => {
  const dockerfile = await read("Dockerfile.preview");
  for (const name of [...RAILWAY_VARIABLES, "PORT", "ZEROS_DEPLOY_ENV", "CF_PAGES"]) {
    assert.doesNotMatch(dockerfile, new RegExp(`^\\s*(?:ENV|ARG)\\s+${name}\\b`, "m"), name);
    assert.doesNotMatch(dockerfile, new RegExp(`^\\s+${name}=`, "m"), name);
  }
  assert.match(dockerfile, /^FROM node:22-bookworm-slim\b/m);
  assert.match(dockerfile, /WRANGLER_SEND_METRICS=false/);
  assert.match(dockerfile, /WRANGLER_HIDE_BANNER=true/);
  assert.match(dockerfile, /npm --prefix apps\/web ci/);
  assert.match(dockerfile, /npm --prefix apps\/web run build:standalone/);
  // 2026-12-01: wrangler exited at start with a permission error on
  // /app/.wrangler/tmp because WORKDIR left /app owned by root.
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const owned = runtime.search(/^RUN .*chown node:node \/app\b/m);
  assert.ok(owned !== -1, "the runtime stage gives /app to the node user");
  assert.ok(owned < runtime.search(/^USER node$/m), "before switching to the node user");
  const ignore = await read("Dockerfile.preview.dockerignore");
  for (const entry of ["**/node_modules", "**/.dev.vars", "**/.env"]) {
    assert.ok(ignore.split("\n").includes(entry), entry);
  }
});

test("the image's Node types match the root workspace lock", async () => {
  const dockerfile = await read("Dockerfile.preview");
  const [, pinned] = dockerfile.match(/@types\/node@(\d+\.\d+\.\d+)/);
  const lock = await read("pnpm-lock.yaml", repoRoot);
  const [, rootVersion] = lock.match(
    /^importers:\n\n  \.:\n[\s\S]*?\n      '@types\/node':\n        specifier: \S+\n        version: (\d+\.\d+\.\d+)/m,
  );
  assert.equal(pinned, rootVersion);
});

test("/healthz is answered before host routing in the middleware", async () => {
  const middleware = await read("functions/_middleware.ts");
  const health = middleware.indexOf("previewHealthResponse(request, env)");
  assert.ok(health > 0);
  assert.ok(health < middleware.indexOf("classifyHost("));
});

test("the control-plane proxy sends the lease and checks the public origin", async () => {
  const proxy = await read("lib/control-plane-proxy.ts");
  assert.match(proxy, /headers: withPreviewLease\(env, \{/);
  assert.match(proxy, /validMutationOrigin\(request, env\)/);
});
