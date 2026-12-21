import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { hostServiceLabel, launchdPlist, systemdUnit } from "../../../src/engine/host/service-definition";
import { discoverLocalProfile } from "../local-carrier";

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "discovers exactly one safe Local host registration without running its launcher", () => {
    const home = mkdtempSync(join(tmpdir(), "host-discovery-"));
    vi.stubEnv("HOME", home);
    try {
      const mac = process.platform === "darwin";
      const dir = join(home, mac ? "Library/LaunchAgents" : ".config/systemd/user");
      const extension = mac ? ".plist" : ".service";
      const id = randomUUID();
      const label = hostServiceLabel(id);
      const file = join(dir, label + extension);
      const profile = join(home, "existing profile");
      const registration = (mac ? launchdPlist : systemdUnit)({
        label, description: "Zeros host", program: join(home, "missing"),
        workingDirectory: profile, logDirectory: join(profile, "logs"), mounts: [profile],
        args: ["--no-global-search-paths", join(home, "launcher"), "host", "service", "run", "--profile", profile],
      });
      expect(discoverLocalProfile()).toBeNull();
      mkdirSync(dir, { recursive: true });
      const other = join(dir, hostServiceLabel(randomUUID()) + extension);
      writeFileSync(file, registration, { mode: 0o600 });
      expect(discoverLocalProfile()).toBe(id);
      writeFileSync(other, "unreadable registration");
      expect(discoverLocalProfile()).toBeNull();
      unlinkSync(other);
      chmodSync(file, 0o622);
      expect(discoverLocalProfile()).toBeNull();
      chmodSync(file, 0o600);
      const ambiguous = mac ? [
        registration.replace(label, hostServiceLabel(randomUUID())),
        registration.replace("</array>", "</array><key>ProgramArguments</key><array><string>/other</string></array>"),
      ] : [registration + "\n[Service]\nExecStart=\nExecStart=/other\n"];
      for (const invalid of ambiguous) {
        writeFileSync(file, invalid);
        expect(discoverLocalProfile()).toBeNull();
      }
      for (const bad of [registration.replace("--profile", "--other"), registration.replace(profile, "relative"),
        registration.replace(profile, profile + "/..")]) {
        writeFileSync(file, bad);
        expect(discoverLocalProfile()).toBeNull();
      }
      unlinkSync(file);
      const external = join(home, "outside");
      writeFileSync(external, registration);
      symlinkSync(external, file);
      expect(discoverLocalProfile()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
