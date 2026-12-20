import type { Plugin } from "esbuild";
import type { UserConfig } from "vitest/config";

export declare const DESIGN_ENGINE: string;
export declare function designHostSubstitute(path: string): string | undefined;
export declare function designEngineViolations(inputs: readonly string[]): string[];
export declare const designEnginePlugin: Plugin;
export declare function designEngineVitePlugin(): NonNullable<UserConfig["plugins"]>[number];
