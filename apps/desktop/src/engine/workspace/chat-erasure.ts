import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  emptyWriteAheadLog, eraseNotedChat, finishChatErasure, keepChatErasure, pendingChatErasures, type ChatErasure,
} from "../db/chat-deletion";
import { isKnownRepoRoot, movedFolder } from "../db/projects";
import { deleteChatsSnapshotRefs, isNoRepository } from "../git/turns-git";

const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Git also says "not a repository" about one that it cannot read, so the disk is asked too: like Git, in the real
 *  folder and the ones above it, up to a link to a repository elsewhere. */
function hasRepository(folder: string): boolean {
  try {
    for (let at = realpathSync(folder); ; at = path.dirname(at)) {
      const entry = path.join(at, ".git"), found = statSync(entry, { throwIfNoEntry: false });
      if (found?.isDirectory()) return true;
      if (found) {
        const linked = /^gitdir: (.+)$/m.exec(readFileSync(entry, "utf8"))?.[1];
        return !linked || !!statSync(path.resolve(at, linked));
      }
      if (at === path.dirname(at)) return false;
    }
  } catch (error) {
    return !isMissing(error);
  }
}

/** Returns the folders that a later start has to try again: Git refused, or a repository that is still in Zeros was
 *  moved or is on a disk that is not connected. One that is gone took its file copies with it. */
async function deleteFileCopies({ chatId, roots }: ChatErasure): Promise<string[]> {
  const left: string[] = [];
  for (const root of new Set(roots.flatMap(folder => [folder, movedFolder(folder)]))) {
    try {
      statSync(root);
      await deleteChatsSnapshotRefs(root, [chatId]);
    } catch (error) {
      if (isMissing(error) ? isKnownRepoRoot(root) : !isNoRepository(error) || hasRepository(root)) left.push(root);
    }
  }
  return left;
}

/** Finishes the chat deletions that the database has a note of, one chat at a time and never in the way of a request. */
export class ChatErasures {
  private readonly controller = new AbortController();
  private flight: Promise<void> = Promise.resolve();

  /** Settles when everything noted so far is done or waits for the next start. */
  start(): Promise<void> {
    return this.flight = this.flight.then(() => this.run()).catch(error => {
      console.warn(`[Zeros] deleting chats goes on at the next start: ${error instanceof Error ? error.name : "error"}`);
    });
  }

  /** Joined before the database closes. What is left keeps its note. */
  stop(): Promise<void> {
    this.controller.abort();
    return this.flight;
  }

  private async run(): Promise<void> {
    const { signal } = this.controller;
    if (signal.aborted) return;
    const pending = pendingChatErasures();
    if (!pending.length) return;
    for (const chatId of pending) {
      await nextTurn();
      if (signal.aborted) return;
      const erasure = eraseNotedChat(chatId);
      if (!erasure) continue;
      const left = await deleteFileCopies(erasure);
      if (left.length) keepChatErasure(chatId, left);
      else finishChatErasure(chatId);
    }
    for (let attempt = 0; attempt < 5 && !emptyWriteAheadLog(); attempt++) {
      try { await delay(1_000, undefined, { signal }); } catch { return; }
    }
  }
}
