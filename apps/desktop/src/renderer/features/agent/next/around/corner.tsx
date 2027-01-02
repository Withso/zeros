import { toast } from "../../../../shared/ui/primitives/elements/toast";
import { isInternalFeatureActive } from "../../../settings/internal-features";
import { AgentNoticeText } from "../../agent-notice";
import { Notice, type NoticeProps } from "../look";

/** What has nothing to do with the next message of the chat somebody is in: for every chat, something they clicked, or another chat. */
export type CornerNote = Pick<NoticeProps, "agent" | "sign" | "red" | "title" | "main" | "also"> & {
  /** The same one takes its own place. */
  id?: string;
  more?: string;
  /** A program's own words, behind Details. */
  details?: string;
  /** It stays until somebody closes it. */
  stays?: true;
  onClose?: () => void;
};

/** One line in the corner that looks like the one above the box. With the switch off, `today` says it as always. */
export function sayInCorner({ id, details, stays, onClose, main, also, ...note }: CornerNote, today?: () => void): void {
  if (!isInternalFeatureActive("agentChat")) { today?.(); return; }
  toast.line((close) => {
    const act = (action: typeof main) => action && { ...action, onClick: () => { action.onClick(); close(); } };
    return (
      // The card's own edge stands where the box's edge would.
      <div className="-ml-0.5">
        <Notice {...note} details={details && <AgentNoticeText message={details} />} main={act(main)} also={act(also)} onClose={close} />
      </div>
    );
  }, { id, onDismiss: onClose, duration: stays ? Infinity : main || also || details ? 8000 : note.red ? 6000 : 4000 });
}
