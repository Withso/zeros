import type { KeyObject } from "node:crypto";
export function digest(data: string | Uint8Array): string;
export function inventory(dir: string, names: readonly string[]): { name: string; bytes: number; digest: string }[];
interface Built { platform: string; arch: string; files: readonly string[] }
export function signRelease(dir: string, release: Built & { version: number; compatibility: object; name?: string }, key: KeyObject): string;
export function signStandalone(dir: string, kept: Built & { release: string }, key: KeyObject): void;
