import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ZerosEngine } from "../zeros-engine";
import type { TransportClient } from "../transport/types";
import { DESIGN_CANVAS_ITEMS_CAPABILITY } from "@zeros/protocol/design-canvas-items";
import { DESIGN_DIRECTORIES_CAPABILITY } from "@zeros/design-runtime/directories";
import { DESIGN_FRAMES_CONFIRM_CAPABILITY } from "@zeros/design-runtime/frame-confirm";
import { DESIGN_CATALOG_READ_CAPABILITY, DESIGN_CATALOG_WIDE_BATCHES_CAPABILITY, DESIGN_COMPONENT_BINDINGS_CAPABILITY, DESIGN_COMPONENT_IDENTITY_CAPABILITY, DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_FRAMES_CHANGES_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY, DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY } from "@zeros/protocol/design-catalog";
import { DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_THUMBNAILS_STORE_CAPABILITY } from "@zeros/protocol/design-capture";
import { DESIGN_SOURCE_SURFACES_CAPABILITY } from "@zeros/protocol/design-surface";
import { DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY } from "@zeros/protocol/design-relocation";
import { CONVERSATION_REPLAY_CAPABILITY } from "@zeros/protocol/conversation-replay";
import { CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY } from "@zeros/protocol/code-review";
import { ACP_RUNTIME_PREPARE_CAPABILITY } from "@zeros/protocol/messages";
import { TERMINAL_COMMANDS_CAPABILITY } from "@zeros/protocol/terminal-command";
import { WORKSPACE_TITLE_CODE_POINTS_FEATURE } from "@zeros/protocol/workspace-display-name";

const connect = (
  ZerosEngine.prototype as unknown as {
    handleConnect(this: unknown, client: TransportClient): Promise<void>;
  }
).handleConnect;
describe("Design catalog capability advertisement", () => {
  it.each(["local", "cloud"] as const)(
    "advertises canonical replay and keeps preview preparation Local for %s connections",
    async (kind) => {
      vi.stubEnv("SHELL", "/bin/bash");
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const client: TransportClient = {
        id: "catalog-client",
        kind,
        send: vi.fn(),
        close: vi.fn(),
      };
      await connect.call(
        {
          activePromptContexts: new Map(),
          cloudWorker: false,
          cloudCommands: null,
          root: "/local",
          local: { instanceNonce: "35ef3559-bfe6-4c0b-8f93-6ce3c3be348a" },
          framework: "unknown",
          actualPort: 1,
        },
        client,
      );
      expect(client.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ENGINE_READY",
          capabilities: [DESIGN_CATALOG_READ_CAPABILITY, CONVERSATION_REPLAY_CAPABILITY, ...(kind === "local" ? [DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_SOURCE_SURFACES_CAPABILITY,
            // Component options ride the prepared frame record, which only a Local engine serves.
            DESIGN_COMPONENT_OPTIONS_CAPABILITY,
            DESIGN_COMPONENT_IDENTITY_CAPABILITY,
            // Lint rows ride the same Local preparation reply, or a Local lint read.
            DESIGN_FRAMES_PREPARE_LINT_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY,
            // Bindings ride the same Local records.
            DESIGN_COMPONENT_BINDINGS_CAPABILITY,
            DESIGN_COPY_PLACEMENT_CAPABILITY, // Stored thumbnails need no capture host; batch rendering does, and none runs here.
            DESIGN_LINKED_COMPONENT_COPY_CAPABILITY,
            DESIGN_CUT_PASTE_CAPABILITY,
            DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, DESIGN_THUMBNAILS_STORE_CAPABILITY, DESIGN_FRAMES_CHANGES_CAPABILITY,
            // Canvas items are written through Local Design routes only.
            DESIGN_CANVAS_ITEMS_CAPABILITY, DESIGN_FRAMES_CONFIRM_CAPABILITY, DESIGN_DIRECTORIES_CAPABILITY,
            // Wide catalog batches are Local: a remote transport keeps 256 KB replies.
            DESIGN_CATALOG_WIDE_BATCHES_CAPABILITY] : []), CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY,
            ...(kind === "local" ? [WORKSPACE_TITLE_CODE_POINTS_FEATURE, ACP_RUNTIME_PREPARE_CAPABILITY, ...(process.platform === "win32" ? [] : [TERMINAL_COMMANDS_CAPABILITY])] : [])],
        }),
      );
      expect(JSON.stringify(vi.mocked(client.send).mock.calls)).not.toContain(
        "largeCatalog",
      );
    },
  );
});
