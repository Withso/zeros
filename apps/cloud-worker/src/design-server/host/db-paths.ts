import type * as Engine from "@zeros/design-engine/host/db-paths";
import { designHost } from "../host-state";

export const zerosDataDir: typeof Engine.zerosDataDir = () => designHost().dataDir;
export const zerosChannelDataDir: typeof Engine.zerosChannelDataDir = () => designHost().dataDir;
