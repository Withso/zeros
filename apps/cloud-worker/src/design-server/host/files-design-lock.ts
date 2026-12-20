import type * as Engine from "@zeros/design-engine/host/files-design-lock";

// The legacy Design ACL fence exists only on macOS checkouts; a VM checkout never had one.
export const designLockSupported: typeof Engine.designLockSupported = () => false;
export const unfenceDesignDirFiles: typeof Engine.unfenceDesignDirFiles = async () => ({ changed: 0, failed: [] });
export const unlockCodebase: typeof Engine.unlockCodebase = async () => ({ changed: 0, failed: [] });
