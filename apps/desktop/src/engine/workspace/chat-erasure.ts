import { existsSync } from "node:fs";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  emptyWriteAheadLog, eraseChat, finishChatErasure, pendingChatErasures, type ChatErasure,
} from "../db/chat-deletion";
import { deleteChatsSnapshotRefs, isGitWorkTree } from "../git/turns-git";

/** A repository that is gone took its file copies with it. False: Git refused, so a later start tries again. */
async function deleteFileCopies({ chatId, roots }: ChatErasure): Promise<boolean> {
  let done = true;
  for (const root of new Set(roots)) {
    if (!existsSync(root) || !(await isGitWorkTree(root))) continue;
    try { await deleteChatsSnapshotRefs(root, [chatId]); } catch { done = false; }
  }
  return done;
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
    for (const erasure of pending) {
      await nextTurn();
      if (signal.aborted) return;
      eraseChat(erasure.chatId, erasure.roots);
      if (await deleteFileCopies(erasure)) finishChatErasure(erasure.chatId);
    }
    for (let attempt = 0; attempt < 5 && !emptyWriteAheadLog(); attempt++) {
      try { await delay(1_000, undefined, { signal }); } catch { return; }
    }
  }
}
