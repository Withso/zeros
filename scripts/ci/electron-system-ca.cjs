const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { X509Certificate } = require("node:crypto");
const tls = require("node:tls");
const { app } = require("electron");

app.whenReady().then(() => {
  const start = performance.now();
  const defaults = tls.getCACertificates("default");
  const system = tls.getCACertificates("system");
  console.log(`Electron ${process.versions.electron}: ${defaults.length} default, ${system.length} system certificates`);
  assert.ok(defaults.length > 0 && system.length > 0);
  tls.setDefaultCACertificates([...defaults, ...system]);
  console.log(`Certificate setup took ${Math.round(performance.now() - start)} ms`);
  // Electron can re-encode PEM when installing the combined list.
  const fingerprint = pem => new X509Certificate(pem).fingerprint256;
  const installed = new Set(tls.getCACertificates("default").map(fingerprint));
  assert.ok(defaults.every(cert => installed.has(fingerprint(cert))), "Lost a default certificate");
  assert.ok(system.every(cert => installed.has(fingerprint(cert))), "Missing a system certificate");
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
