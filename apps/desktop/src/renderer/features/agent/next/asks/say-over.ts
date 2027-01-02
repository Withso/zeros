import { toast } from "../../../../shared/ui/primitives/elements/toast";

/** Somebody else answered meanwhile, or its time ran out, so this answer didn't count. */
export const sayOver = (requestId: string) => void toast.info("That request is no longer waiting.", { id: `remote-answer-${requestId}` });
