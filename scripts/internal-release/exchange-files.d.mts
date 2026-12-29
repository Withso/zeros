export type ExchangeFile = { name: string; bytes: number; digest: string };
export function addExchangeList(dir: string, platform: string, enabled: boolean): void;
export function exchangeList(version: Buffer, platform: string): ExchangeFile[] | null;
export function waitingFile(name: string): string;
