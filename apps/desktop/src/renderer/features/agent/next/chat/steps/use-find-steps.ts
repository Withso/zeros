import { useContext, useMemo, useState } from "react";
import { useLocalLinks } from "../../../local-links/context";
import { chipLink, isCloudChipLink, isComputerChipLink } from "../../../local-links/model";
import { placeName } from "../../../renderers/handover-presentation";
import { useRemoteMachines } from "../../../../remote-hosts/remote-workspaces-sync";
import { useShowInBetweenMessages } from "../../../../settings/in-between-messages";
import { useNextChat } from "../../next-chat";
import { createFindSteps, type FindStepNames, type FindSteps } from "./step-find";
import { StepsKnownContext } from "./step-known";

/** How find in chat reads the steps of the new agent chat. Undefined in today's chat, which find reads by itself. */
export function useFindSteps(): FindSteps | undefined {
  const next = useNextChat(), links = useLocalLinks(), machines = useRemoteMachines(), between = useShowInBetweenMessages();
  const known = useContext(StepsKnownContext), [read] = useState(createFindSteps);
  const names = useMemo((): FindStepNames => ({
    known,
    place: (computer) => placeName(computer, machines.find(({ hostId }) => hostId === computer)?.name),
    ref: (ref) => {
      const link = ref.href ? chipLink(ref.href, links.scheme) : null;
      const here = link && !isComputerChipLink(link) && !isCloudChipLink(link) ? (link.kind === "chat" ? links.index?.chats : links.index?.workspaces)?.get(link.id) : undefined;
      return (here?.available ? here.label : ref.name) ?? "";
    },
  }), [known, machines, links.scheme, links.index]);
  const scheme = links.enabled ? links.scheme : null;
  return useMemo(() => next ? (events, options) => read(events, { ...options, names, scheme, inBetweenOutside: options.inBetweenOutside && (between || options.live) }) : undefined, [next, read, names, scheme, between]);
}
