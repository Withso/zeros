import { useInternalFeatureActive } from "../settings/internal-features";

/** Whether this person has Automations at all: the page, its rail item, the sidebar section and the line in a chat. */
export const useAutomationsOffered = (): boolean => useInternalFeatureActive("automations");
