import type * as Engine from "@zeros/design-engine/host/cli-invocation";
import { unavailable } from "../host-state";

export const engineCliInvocation: typeof Engine.engineCliInvocation = () => { throw unavailable("Design verification"); };
