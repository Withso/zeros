import { useMemo } from "react";
import { getLimitResumes, limitStop, useLimitWait } from "./limit-resume";
import { isRemoteSession } from "./remote-session";
import { useSessionsStore } from "./sessions-store";

export interface LimitResumeActions {
  /** Zeros sends the message again at the reset. */
  waiting: boolean;
  start(): void;
  cancel(): void;
}

/** What the last message of a chat offers when it stopped at a usage limit whose reset is known. */
export function useLimitResume(chatId: string, resetsAt: number | undefined, offered: boolean): LimitResumeActions | undefined {
  const waiting = useLimitWait(chatId)?.resetsAt === resetsAt;
  const resumable = useSessionsStore((state) => offered && resetsAt !== undefined &&
    limitStop(state.sessions[chatId])?.resetsAt === resetsAt);
  return useMemo(() => resumable && !isRemoteSession(chatId) ? {
    waiting,
    start: () => { if (!getLimitResumes()?.wait(chatId)) throw new Error("Couldn’t wait for the reset. Try again."); },
    cancel: () => getLimitResumes()?.cancel(chatId),
  } : undefined, [chatId, resumable, waiting]);
}
