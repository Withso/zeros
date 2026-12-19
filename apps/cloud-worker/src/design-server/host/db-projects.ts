import type * as Engine from "@zeros/design-engine/host/db-projects";
import { designHost, samePath } from "../host-state";

const checkoutAt = (root: string) => root ? designHost().checkouts().find(checkout => samePath(checkout.path, root)) : undefined;
export const isKnownRepoRoot: typeof Engine.isKnownRepoRoot = root => !!checkoutAt(root);
export const projectNameForRoot: typeof Engine.projectNameForRoot = root => checkoutAt(root)?.repository.split("/").pop() ?? null;
