import type { BuiltPlace } from "../../apps/desktop/src/cli-place";
export function builtPlace(env?: Record<string, string | undefined>, relay?: string): BuiltPlace | null;
export function appPlace(channel: string | undefined, env?: Record<string, string | undefined>, on?: boolean, relay?: string): BuiltPlace | null;
