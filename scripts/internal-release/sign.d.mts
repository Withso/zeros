import type { KeyObject } from "node:crypto";
export function digest(data: string | Uint8Array): string;
export function inventory(dir: string, names: readonly string[]): { name: string; bytes: number; digest: string }[];
export function startOf(dir: string, files: readonly string[]): string[];
export function issuerList(keys: readonly KeyObject[]): string;
interface Built { platform: string; arch: string; files: readonly string[]; form?: 1 | 2 }
export function signRelease(dir: string, release: Built & { version: number; compatibility: object; name?: string; start?: readonly string[] }, ...keys: KeyObject[]): string;
export function signStandalone(dir: string, kept: Built & { release: string }, ...keys: KeyObject[]): void;
