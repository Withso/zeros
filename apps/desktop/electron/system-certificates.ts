import tls from "node:tls";

// Electron's Node runtime is newer than the repository's Node declarations.
interface CertificateStore {
  getCACertificates(source: "default" | "system"): string[];
  setDefaultCACertificates(certificates: string[]): void;
}

export function installSystemCertificates(
  platform = process.platform,
  store: CertificateStore = tls as typeof tls & CertificateStore,
): void {
  if (platform !== "darwin") return;
  try {
    const defaults = store.getCACertificates("default");
    const system = store.getCACertificates("system");
    if (!defaults.length || !system.length) throw new Error("Empty certificate list");
    store.setDefaultCACertificates([...defaults, ...system]);
  } catch {
    console.warn("[Zeros] Could not load Mac certificates. Keeping the default trust list.");
  }
}
