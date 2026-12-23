// Preloaded into the installed CLI by the Relay journey's rehearsal only: the
// sign-in service and the Dev preview answer on loopback. An agent's download
// may wait half way for a file, so a test can look at it on any network.
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

// Several rehearsed machines are this one: each says its own name.
if (process.env.ZEROS_JOURNEY_HOSTNAME) {
  os.hostname = () => process.env.ZEROS_JOURNEY_HOSTNAME;
  syncBuiltinESMExports();
}
// github.com is a bare repository here, for the host's own transfers only.
if (process.env.ZEROS_JOURNEY_GITHUB) {
  const { execFile } = childProcess, run = promisify(execFile);
  childProcess.execFile = Object.assign((...args) => execFile(...args), { [promisify.custom]: (file, args, options) => {
    const local = args?.map(arg => /^https:\/\/github\.com\//.test(arg) ? process.env.ZEROS_JOURNEY_GITHUB : arg);
    return local?.some((arg, at) => arg !== args[at]) ? run(file, local, { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } }) : run(file, args, options);
  } });
  syncBuiltinESMExports();
}
const real = globalThis.fetch;
const held = async (response, file) => {
  let left = Number(response.headers.get("content-length")) / 2;
  if (!response.ok || !left) return response;
  const body = response.body.pipeThrough(new globalThis.TransformStream({
    async transform(chunk, out) {
      out.enqueue(chunk);
      left -= chunk.length;
      while (left < 0 && !existsSync(file)) await new Promise(done => setTimeout(done, 50));
    },
  }));
  return new globalThis.Response(body, { status: response.status, headers: response.headers });
};
globalThis.fetch = (input, init) => {
  const url = new globalThis.URL(input instanceof globalThis.Request ? input.url : input);
  if (url.origin === "https://api.workos.com") return real(`${process.env.ZEROS_JOURNEY_PREVIEW}/workos${url.pathname}`, init);
  if (url.origin === "https://dev-api.zeros.build") return real(`${process.env.ZEROS_JOURNEY_PREVIEW}/preview${url.pathname}`, init);
  const answer = real(input, init);
  return process.env.ZEROS_JOURNEY_HOLD && init?.redirect === "manual" ? answer.then(response => held(response, process.env.ZEROS_JOURNEY_HOLD)) : answer;
};
