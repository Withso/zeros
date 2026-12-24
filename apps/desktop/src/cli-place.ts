// Where this program signs in. A Dev package names a preview (`--preview zd-<id>/<lease>`), once or each time. A released
// one has its only place built in, and nothing on the computer names another: no option, variable or file.
import type { HostRelayEnvironment } from "@zeros/protocol/relay/environments";
import { previewControlPlaneBase } from "../electron/dev-workos-auth-policy";

export interface BuiltPlace {
  /** What its files are called, and what a command is given inside the program in place of a preview. */
  place: "alpha";
  /** For people: "Zeros Alpha". */
  title: string;
  api: string;
  auth: { clientId: string; issuer: string; jwksUrl: string; audience: string };
  /** The origin of its Relay, the only one a host or an app of this build ever dials. */
  relay: string;
  /** Where its packages lie: a GitHub release of our own repository. */
  packages: string;
}
declare const __ZEROS_CLI_PLACE__: BuiltPlace | null | undefined;
export const builtPlace: BuiltPlace | null = typeof __ZEROS_CLI_PLACE__ === "undefined" ? null : __ZEROS_CLI_PLACE__;

const PREVIEW = "zd-(?:[1-9][0-9]?|[a-z0-9]{8})", LEASE = "[0-9a-f]{12}";
const place = builtPlace ? new RegExp(`^${builtPlace.place}$`) : new RegExp(`^${PREVIEW}/${LEASE}$`);
const name = builtPlace ? place : new RegExp(`^${PREVIEW}-${LEASE}$`);
/** A preview, or the built-in place. */
export const isPlace = (value: string): boolean => place.test(value);
/** The same as the name of its files. */
export const isPlaceName = (value: string): boolean => name.test(value);

/** In the person's home, so that a released program never opens what a Dev one keeps. */
export const CLI_FOLDER = builtPlace ? `.zeros-cli-${builtPlace.place}` : ".zeros-cli-dev";
export const SERVER_TITLE = builtPlace?.title ?? "Zeros Dev";

/** The control plane there. */
export function placeBase(value: string): string | null {
  if (!isPlace(value)) return null;
  return builtPlace ? builtPlace.api : previewControlPlaneBase(new URL("https://dev-api.zeros.build/p/" + value));
}

/** Of an account's rooms: a Dev preview issues staging tickets only. */
export const ACCOUNT_RELAY: HostRelayEnvironment = builtPlace?.place ?? "staging";

/** For a command a person is told to run: nothing where the place is built in. `value`: also as the name of its files. */
export const atPlace = (value: string): string => builtPlace ? "" : ` --preview ${value.replace(/-(?=[0-9a-f]{12}$)/, "/")}`;

/** What a person reads about its commands, as this program takes them: without the option, and without the lines that are only about it. */
export function wordsHere(text: string): string {
  if (!builtPlace) return text;
  return text.split("\n").filter(line => !/^For a direct host|^Add --preview |--preview .* names the preview once|\(Dev previews only\)| machine approver /.test(line)).join("\n")
    .replace(/\(--preview (?:<slot>|zd-<id>)\/<lease> \| ([^)]*)\)/g, "[$1]")
    .replace(/ \[--relay <origin>\]| --relay(?: <origin>)?/g, "")
    .replace(/ \[--preview (?:<slot>|zd-<id>)\/<lease>\]/g, "").replace(/ add --preview <slot>\/<lease> and/g, "")
    .replace(/(?: with)? --preview(?: (?:<slot>|zd-<id>)\/<lease>)?/g, "");
}
