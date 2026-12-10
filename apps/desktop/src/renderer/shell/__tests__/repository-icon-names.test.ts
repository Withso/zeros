import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../../state/projects-store";

const registry = vi.hoisted(() => ({ projects: [] as Project[] }));
const { passthrough } = vi.hoisted(() => ({
  passthrough: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("../../state/use-projects", () => ({ useProjects: () => ({ projects: registry.projects, refresh: () => {} }) }));
vi.mock("../../shared/ui/primitives/dialog", () => ({
  Dialog: passthrough, DialogContent: passthrough, DialogBody: passthrough, DialogFooter: passthrough,
  DialogDescription: passthrough, DialogHeader: passthrough, DialogTitle: passthrough,
}));
vi.mock("../../shared/ui/primitives/tabs", () => ({
  Tabs: passthrough, TabsList: passthrough, TabsTrigger: passthrough, TabsContent: passthrough,
}));
vi.mock("../../shared/ui/primitives/tooltip", () => ({ Tooltip: passthrough }));

import { RepositoryIcon } from "../../features/repositories/repository-icon";
import { setRepositoryIconChoice } from "../../features/repositories/repository-icons";
import { RepositoryIconDialog } from "../repository-icon-dialog";

class MemStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  get length() { return this.values.size; }
}

const clone: Project = { id: "local", name: "batch-folder", repoRoot: "/repos/batch-folder", repoSlug: "withso-fixture",
  originUrl: "git@github.com:withso/fixture.git", isGitRepository: true, addedAt: 1 };
const cloud: Project = { id: "cloud-repository:11111111-1111-4111-8111-111111111111:github.com:withso/fixture", name: "fixture",
  repoRoot: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
  repoSlug: "cloud-11111111-1111-4111-8111-111111111111:github.com:withso/fixture",
  originUrl: "https://github.com/withso/fixture.git", isGitRepository: true, addedAt: 2 };

describe("repository icons name what their label names", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = new MemStorage() as unknown as Storage;
    registry.projects = [clone, cloud];
  });
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("draws the placeholder initial from the display name", () => {
    expect(renderToStaticMarkup(createElement(RepositoryIcon, { project: clone }))).toContain(">B<");
    expect(renderToStaticMarkup(createElement(RepositoryIcon, { project: clone, name: "Fixture" }))).toContain(">F<");
  });

  it("repaints a cloud header when its Local clone's icon changes or the clone is removed", () => {
    const header = () => renderToStaticMarkup(createElement(RepositoryIcon, { project: cloud }));
    setRepositoryIconChoice(clone.repoRoot, { kind: "emoji", value: "🚀" });
    expect(header()).toContain("🚀");
    setRepositoryIconChoice(clone.repoRoot, { kind: "emoji", value: "🛰️" });
    expect(header()).toContain("🛰️");
    registry.projects = [cloud];
    expect(header()).not.toContain("🛰️");
  });

  it("shows a cloud header the icon it borrows from a Local clone, and still offers the automatic icon", () => {
    setRepositoryIconChoice(clone.repoRoot, { kind: "lucide", value: "rocket" });
    const html = renderToStaticMarkup(createElement(RepositoryIconDialog, { project: cloud, open: true, onOpenChange: () => {} }));
    expect(html).toMatch(/aria-label="Rocket" aria-selected="true"/);
    expect(html).toContain("Using this repository&#x27;s icon from this Mac");
    expect(html).toContain("Use automatic");
    const own = renderToStaticMarkup(createElement(RepositoryIconDialog, { project: clone, name: "Fixture", open: true, onOpenChange: () => {} }));
    expect(own).toContain("Change icon for Fixture");
    expect(own).not.toContain("from this Mac");
  });
});
