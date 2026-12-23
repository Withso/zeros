export const SEALED_FOR_MS: number;
export function checkOf(publicHalf: Uint8Array): string;
export function seal(publicHalf: string, check: string, values: Record<string, string>, now?: number): string;
export interface Waiting { publicHalf: string; check: string; open(file: string, now?: number): Record<string, string> }
export function sealedFor(): Waiting;
export function receiveSealed(file: string, waiting: Waiting, limit?: number): Promise<Record<string, string>>;
