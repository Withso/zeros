// Downloads of an agent's page: the question goes to the chat, the card to its
// Browser tab, and the agent hears where each file is or why there is none.

import type { BrowserSessionNotice } from "@zeros/protocol/browser-tools";

import { quotedDownloadName, shortDownloadSite, type DownloadFailure, type DownloadView } from "../../shared/browser-downloads";
import { downloadSite, pageTitle } from "./download-address";
import type { BrowserDownloads, DownloadOutcome, DownloadSource } from "./downloads";

export const AGENT_DOWNLOAD_LIMITS = { bytes: 100 * 1024 * 1024, ms: 5 * 60_000 };

export interface OpenQuestion {
  relabel(label: string): void;
  close(): void;
}

export interface AgentDownloadPage {
  sessionId: string;
  page(): { url: string; title: string };
  isNewClick(): boolean;
  downloads(): Pick<BrowserDownloads, "answer">;
  /** Asks in the chat. `opened` gets what changes or closes the question. */
  ask(question: { label: string; origin: string; url: string }, opened: (question: OpenQuestion) => void): Promise<boolean>;
  notice(notice: BrowserSessionNotice): void;
  keep(name: string): string;
}

/** The chat's question. The agent's click started all of them. */
export function agentDownloadQuestion({ fileName, count }: Pick<DownloadView, "fileName" | "count">, origin: string): string {
  const more = count > 1 ? ` and ${count - 1} more ${count === 2 ? "file" : "files"}` : "";
  return `Download ${quotedDownloadName(fileName)}${more} from ${shortDownloadSite(origin)}`;
}

export function agentDownloadSource(input: AgentDownloadPage): DownloadSource {
  const questions = new Map<string, { label: string; count: number; open?: OpenQuestion }>();
  const ask = async (view: DownloadView): Promise<void> => {
    const origin = view.site;
    if (!origin) {
      input.downloads().answer(view.id, false);
      return;
    }
    const label = agentDownloadQuestion(view, origin);
    const known = questions.get(view.id);
    if (known) {
      known.count = view.count;
      if (known.label !== label) {
        known.label = label;
        known.open?.relabel(label);
      }
      return;
    }
    const question: { label: string; count: number; open?: OpenQuestion } = { label, count: view.count };
    questions.set(view.id, question);
    const page = input.page().url;
    let allowed = false;
    try {
      allowed = await input.ask(
        { label, origin, url: downloadSite(page, "") === origin ? page : `${origin}/` },
        (open) => {
          question.open = open;
        },
      );
    } catch {
      allowed = false;
    }
    questions.delete(view.id);
    input.downloads().answer(view.id, allowed, question.count);
  };
  return {
    key: input.sessionId,
    isNewClick: () => input.isNewClick(),
    site: (url) => downloadSite(url, input.page().url),
    title: () => {
      const { url, title } = input.page();
      return pageTitle(title, url);
    },
    limits: AGENT_DOWNLOAD_LIMITS,
    keep: (name) => input.keep(name),
    show: (view) => {
      if (view.state === "ask") {
        void ask(view);
        return;
      }
      questions.get(view.id)?.open?.close();
      input.notice({
        kind: "download",
        downloadId: view.id,
        state: view.state === "gone" ? "cancelled" : view.state,
        fileName: view.fileName,
        receivedBytes: view.receivedBytes,
        totalBytes: view.totalBytes,
        count: view.count,
        folder: view.folder,
        ...(view.site ? { site: view.site } : {}),
        ...(view.failure ? { failure: view.failure } : {}),
      });
    },
  };
}

export interface AgentDownload {
  kind: "browser-download";
  /** The agent's own copy. */
  path: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  downloadedAt: number;
  /** The person's copy. */
  savedTo?: string;
  note?: string;
}

export interface AgentDownloadRefusal {
  name: string;
  reason: "not-allowed" | "downloads-off" | "too-many" | DownloadFailure;
  message: string;
}

const PAGE_IS_FINE = "The page started this file correctly, so its code needs no change.";
const FAILURE: Record<DownloadFailure, string> = {
  "too-large": "Files over 100 MB aren't downloaded in the agent's browser.",
  "timed-out": "It took longer than 5 minutes, so it was stopped.",
  interrupted: "The connection ended before the file was complete.",
  "not-saved": "The file couldn't be saved on this Mac.",
};

/** What the agent hears about one file. */
export function agentDownloadResult(
  outcome: DownloadOutcome,
  { url, at }: { url: string; at: number },
): { download: AgentDownload } | { refusal: AgentDownloadRefusal } | null {
  switch (outcome.state) {
    case "saved":
    case "failed": {
      if (outcome.kept === null) {
        return outcome.state === "saved"
          ? null
          : { refusal: { name: outcome.name, reason: outcome.failure, message: FAILURE[outcome.failure] } };
      }
      return {
        download: {
          kind: "browser-download",
          path: outcome.kept,
          name: outcome.name,
          mimeType: outcome.mimeType,
          size: outcome.bytes,
          url,
          downloadedAt: at,
          ...(outcome.state === "saved"
            ? { savedTo: outcome.savedTo }
            : { note: "The download works. Only the user's copy couldn't be saved to their folder for downloads (Zeros Settings > Browser)." }),
        },
      };
    }
    case "off":
      return {
        refusal: {
          name: outcome.name,
          reason: "downloads-off",
          message: `Downloads are turned off in Zeros Settings > Browser, and only the user can turn them on. Nothing was saved. ${PAGE_IS_FINE}`,
        },
      };
    case "denied":
      return {
        refusal: { name: outcome.name, reason: "not-allowed", message: `The user didn't allow this download. Nothing was saved. ${PAGE_IS_FINE}` },
      };
    case "limit":
      return {
        refusal: { name: outcome.name, reason: "too-many", message: "One action may start 10 files. This one was not saved." },
      };
    case "stopped":
      return null;
  }
}
