import { useEffect, useState } from "react";
import { turnResetCount } from "@/renderer/platform/turns";

// Only the checkpoint owner knows about unreported omissions in later turns.
// Older workers have no count, so retain the one from recorded summaries.
export function useResetFileCount(open: boolean, chatId: string, turnId: string, fallback: number) {
  const [result, setResult] = useState<{ chatId: string; turnId: string; count: number }>();
  useEffect(() => {
    if (!open) return;
    let active = true;
    void turnResetCount(chatId, turnId).then(count => {
      if (active && count !== undefined) setResult({ chatId, turnId, count });
    }).catch(() => {});
    return () => { active = false; };
  }, [open, chatId, turnId]);
  return result?.chatId === chatId && result.turnId === turnId ? result.count : fallback;
}
