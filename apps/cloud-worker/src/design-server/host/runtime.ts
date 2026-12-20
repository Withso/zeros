import type * as Engine from "@zeros/design-engine/host/runtime";

export const isDevRuntime: typeof Engine.isDevRuntime = () => false;
