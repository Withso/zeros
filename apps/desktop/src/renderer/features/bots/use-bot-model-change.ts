// Changing a saved Bot's model from the writing field. A choice shows at once
// and is saved for the next message; it sends nothing and starts nothing.

import { useCallback, useEffect, useRef, useState } from "react";

import { changeBotModel, type BotProfile } from "../../platform/cloud-bots";
import { toast } from "../../shared/ui/primitives/elements";
import { ControlPlaneError } from "../team/control-plane";
import { lifecycleErrorText } from "./bot-general";
import { publishProfile, refreshBot, refreshBotOptions, type BotsScope } from "./bots-data";
import type { ModelChoice } from "./bots-model";

const sameChoice = (a: ModelChoice, b: ModelChoice) =>
  a.agent === b.agent && a.model === b.model && a.effort === b.effort && a.fast === b.fast;

/** The choice to show, and how to change it. Choices are saved one after
 * another, each against the revision the last one made; a choice made while
 * one is on its way replaces any other still waiting. A refusal drops what
 * waits and shows the saved model again, so another window's change stands. */
export function useBotModelChange(scope: BotsScope, profile: BotProfile | undefined): {
  choice: ModelChoice | null;
  change: (choice: ModelChoice) => void;
  /** While a choice is on its way: whether it was saved. A send waits for it. */
  saving: { readonly current: Promise<boolean> | null };
} {
  const [wanted, setWanted] = useState<ModelChoice | null>(null);
  const latest = useRef(profile);
  useEffect(() => { latest.current = profile; }, [profile]);
  const waiting = useRef<ModelChoice | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);

  const change = useCallback((choice: ModelChoice) => {
    if (!latest.current) return;
    waiting.current = choice;
    setWanted(choice);
    if (saving.current) return;
    saving.current = (async () => {
      let bot = latest.current!;
      try {
        while (waiting.current) {
          const next: ModelChoice = waiting.current;
          waiting.current = null;
          if (sameChoice(next, bot)) continue;
          bot = await changeBotModel(scope.organizationId, bot.id, { expectedRevision: bot.revision, ...next });
          publishProfile(scope, bot);
        }
        return true;
      } catch (error) {
        waiting.current = null;
        if (error instanceof ControlPlaneError && error.status === 422) refreshBotOptions(scope);
        toast.error(lifecycleErrorText(error, bot.name, "Couldn’t change the model"));
        return false;
      } finally {
        saving.current = null;
        setWanted(null);
        refreshBot(scope, bot.id);
      }
    })();
  }, [scope]);

  const choice = wanted ?? (profile ? { agent: profile.agent, model: profile.model, effort: profile.effort, fast: profile.fast } : null);
  return { choice, change, saving };
}
