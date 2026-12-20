import type * as Engine from "@zeros/design-engine/host/git-setup-hooks";
import { unavailable } from "../host-state";

export const repositoryScriptEnv: typeof Engine.repositoryScriptEnv = async () => { throw unavailable("Design style build commands"); };
export const runContainedInlineScript: typeof Engine.runContainedInlineScript = async () => { throw unavailable("Design style build commands"); };
