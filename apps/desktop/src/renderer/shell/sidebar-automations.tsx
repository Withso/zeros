import { useAutomationsOffered } from "../features/automations/automations-access";
import type { HideableSectionId } from "../state/sidebar-section-layout";
import type { SidebarGroupOrderItem } from "./sidebar-group-order-list";

/** The rows of "From automations", or null where Automations aren't offered: then neither the section nor its row in View > Sections exists. */
export function useSidebarAutomations(): { count: number } | null {
  return useAutomationsOffered() ? NONE : null;
}
const NONE = { count: 0 };

/** In View > Sections. It always stands below My workspaces, so it can be hidden but not moved. */
export const automationsMenuItem = ({ count }: { count: number }): SidebarGroupOrderItem & { key: HideableSectionId } =>
  ({ key: "automations", label: "From automations", count, pinned: true });

/** Without runs there is no empty section. */
export function SidebarAutomationsSection() {
  return null;
}
