import * as shared from "@zeros/drive-machine/cli-parse";
import { localDriveEnabled } from "../drive/availability";

export type { ParsedLocalCliArgs } from "@zeros/drive-machine/cli-parse";

export function localCliHelp(topic?: Parameters<typeof shared.localCliHelp>[0], drive = localDriveEnabled()) {
  return shared.localCliHelp(topic, drive);
}

export function parseLocalCliArgs(argv: readonly string[], drive = localDriveEnabled()) {
  return shared.parseLocalCliArgs(argv, drive);
}
