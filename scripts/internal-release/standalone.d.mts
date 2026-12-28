export function windowsLauncher(nodeHash: string, managerHash: string, releaseHash?: string): string;
type Pair = { node: string; program: string };
export function startFile(platform: string, nodeHash: string, managerHash: string, releaseHash?: string): string;
export function transitionFile(platform: string, before: Pair, after: Pair, target?: number): string;
