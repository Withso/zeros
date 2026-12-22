import { useEffect, useState, type ComponentProps } from "react";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { MachinePermissionDialog } from "./machine-controls";

type Question = { id: string; request: ComponentProps<typeof MachinePermissionDialog>["request"] | null };

export function MachinePermissionPrompt() {
  const [question, setQuestion] = useState<Question | null>(null);
  useEffect(() => {
    const stop = nativeListen<Question>("machine-permission", event => {
      setQuestion(current => event.request ? event : current?.id === event.id ? null : current);
    });
    return () => { void stop.then(remove => remove()); };
  }, []);
  if (!question?.request) return null;
  return (
    <MachinePermissionDialog key={question.id} request={question.request} onAnswer={allowed => {
      setQuestion(null);
      void nativeInvoke("remote_hosts_consent_answer", { id: question.id, allowed }).catch(() => {});
    }} />
  );
}
