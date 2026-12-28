import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { claimProfile } from "../../../src/engine/profile-owner";
import { registerDirectHost, registerMacHost, runningMacHosts } from "../../../src/engine/host/direct-registration";
import { hostProfileLayout } from "../../../src/engine/host/profile";
import { hostServiceLabel, hostServiceSpec, launchdPlist, systemdUnit } from "../../../src/engine/host/service-definition";
import { discoverLocalProfile, openLocalHost } from "../local-carrier";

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
      if (!mac) {
        writeFileSync(file, registration.replace("OOMPolicy=continue\n", ""));
        expect(discoverLocalProfile()).toBe(id);
        writeFileSync(file, registration);
      }
      const settings = join(home, ".zeros-host");
      mkdirSync(settings);
      chmodSync(settings, 0o775);
      expect(discoverLocalProfile()).toBe(id);
      chmodSync(settings, 0o700);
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

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "only discovers a live writer, refusing unsafe records and ambiguous service roots", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "host-direct-")));
    vi.stubEnv("HOME", home);
    const profile = join(home, "profile");
    const data = join(profile, "data");
    const profileId = randomUUID();
    let writer = claimProfile(data, "host");
    try {
      const retire = registerDirectHost(profile, profileId);
      const dir = join(home, ".zeros-host", "running");
      const file = join(dir, readdirSync(dir)[0]!);
      const record = readFileSync(file, "utf8");
      expect(Object.keys(JSON.parse(record)).sort()).toEqual(["profileId", "profileRoot", "version", "writerBootId"]);
      expect(discoverLocalProfile()).toBe(profileId);
      chmodSync(file, 0o644);
      expect(discoverLocalProfile()).toBeNull();
      chmodSync(file, 0o600);
      chmodSync(dir, 0o755);
      expect(discoverLocalProfile()).toBeNull();
      chmodSync(dir, 0o700);
      unlinkSync(file);
      const outside = join(home, "copy");
      writeFileSync(outside, record, { mode: 0o600 });
      symlinkSync(outside, file);
      expect(discoverLocalProfile()).toBeNull();
      unlinkSync(file);
      writeFileSync(file, record, { mode: 0o600 });

      const mac = process.platform === "darwin";
      const manager = join(home, mac ? "Library/LaunchAgents" : ".config/systemd/user");
      mkdirSync(manager, { recursive: true });
      const service = join(manager, hostServiceLabel(profileId) + (mac ? ".plist" : ".service"));
      const definition = (root: string) => (mac ? launchdPlist : systemdUnit)(hostServiceSpec(root, {
        profileId, node: join(home, "node"), launcher: join(home, "launcher"),
      }));
      writeFileSync(service, definition(profile));
      expect(discoverLocalProfile()).toBe(profileId);
      for (const conflict of [definition(join(home, "other")), "invalid"]) {
        writeFileSync(service, conflict);
        expect(discoverLocalProfile()).toBeNull();
        expect(openLocalHost(profileId)).toBeNull();
      }
      unlinkSync(service);
      // A damaged or half-written record belongs to no running host, so it cannot hide this one.
      for (const text of ["", "{", record.slice(0, 40), JSON.stringify({ ...JSON.parse(record), version: 2 })]) {
        const damaged = join(dir, "0".repeat(64) + ".json");
        writeFileSync(damaged, text, { mode: 0o600 });
        expect(discoverLocalProfile(), JSON.stringify(text.slice(0, 12))).toBe(profileId);
        unlinkSync(damaged);
      }
      writeFileSync(join(dir, "f".repeat(64) + ".json"), record, { mode: 0o600 });
      expect(discoverLocalProfile()).toBe(profileId);
      unlinkSync(join(dir, "f".repeat(64) + ".json"));
      const second = join(home, "second");
      const secondWriter = claimProfile(join(second, "data"), "host");
      try {
        for (const id of [randomUUID(), profileId]) {
          const remove = registerDirectHost(second, id);
          expect(discoverLocalProfile()).toBeNull();
          if (id === profileId) expect(openLocalHost(profileId)).toBeNull();
          remove();
          expect(discoverLocalProfile()).toBe(profileId);
        }
      } finally {
        secondWriter.release();
      }
      writer.release();
      writer = claimProfile(data, "host");
      expect(discoverLocalProfile()).toBeNull();
      const next = registerDirectHost(profile, profileId);
      retire();
      expect(discoverLocalProfile()).toBe(profileId);
      next();
      expect(discoverLocalProfile()).toBeNull();
    } finally {
      writer.release();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "never finds the app's own engine while it serves this Mac to other devices, only a separate host beside it", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "host-app-")));
    vi.stubEnv("HOME", home);
    const app = join(home, "app-data"), appLock = claimProfile(app, "service");
    const separate = join(home, "profile"), profileId = randomUUID();
    const hostLock = claimProfile(join(separate, "data"), "host");
    try {
      const unregister = registerMacHost(app, { hostId: randomUUID(), profileId: randomUUID() }, hostProfileLayout(join(app, "remote")).root);
      expect(runningMacHosts()).toHaveLength(1);
      expect(discoverLocalProfile()).toBeNull();
      const retire = registerDirectHost(separate, profileId);
      expect(discoverLocalProfile()).toBe(profileId);
      retire();
      unregister();
    } finally {
      hostLock.release();
      appLock.release();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
