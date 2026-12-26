import { realpathSync } from "node:fs";
import path from "node:path";
import { DesignAgentToolError, formatDesignAddress, parseDesignAddress, type DesignAddress } from "@zeros/design-runtime/agent-tools";
import type { DesignAgentMemory } from "./agent-memory";
import { liveDesignDirectories } from "./directory-listing";

export { DesignAgentToolError };

/** One checkout below an agent's working folder. */
export interface DesignAgentCheckout {
  workspaceId: string;
  root: string;
  /** The repository it belongs to, whose settings it inherits. */
  repoRoot: string;
  /** What an address has before a path in this checkout: empty when the agent
   * works in the checkout itself, `web/` when it works in the folder above. */
  prefix: string;
}

/** Where an agent works and what it can reach from there. */
export interface DesignAgentPlace {
  workingFolder: string;
  checkouts: readonly DesignAgentCheckout[];
  /** What this conversation saw. A change needs it. */
  memory?: DesignAgentMemory;
}

/** The checkouts an agent reaches from its working folder. One that starts
 * inside a checkout names files from that checkout's own top. */
export function designAgentPlace(workingFolder: string, checkouts: readonly { id: string; path: string; repoRoot?: string }[], memory?: DesignAgentMemory): DesignAgentPlace {
  const inside = checkouts.find(checkout => `${workingFolder}/`.startsWith(`${checkout.path}/`));
  const top = inside?.path ?? workingFolder;
  return { workingFolder: top, memory, checkouts: (inside ? [inside] : checkouts).map(({ id, path: root, repoRoot = root }) =>
    ({ workspaceId: id, root, repoRoot, prefix: root === top ? "" : `${path.relative(top, root).split(path.sep).join("/")}/` })) };
}

export interface DesignAgentFolder {
  checkout: DesignAgentCheckout;
  /** Relative to the checkout, as the directory registry has it. */
  directory: string;
  /** Its address, `web/Design/`. */
  address: string;
  memory?: DesignAgentMemory;
}

export interface DesignAgentTarget extends DesignAgentFolder {
  /** What follows the Design folder's own address: a frame's file, a page
   * folder with its slash, or nothing. */
  file: string;
  id?: string;
}

/** Every Design folder that is on disk, in checkout order. */
export async function designAgentFolders({ checkouts, memory }: DesignAgentPlace): Promise<DesignAgentFolder[]> {
  const folders = await Promise.all(checkouts.map(async checkout =>
    (await liveDesignDirectories(checkout.root)).map(directory => ({ checkout, directory, address: `${checkout.prefix}${directory}/`, memory }))));
  return folders.flat();
}

/** The address an agent wrote, in the one form answers use. A whole path can
 * also name the real folder of one that goes through a link. */
export function readDesignAgentAddress(value: string, { workingFolder }: DesignAgentPlace): DesignAddress {
  const address = parseDesignAddress(value, workingFolder) ?? parseDesignAddress(value, realpathSync(workingFolder));
  if (!address) throw new DesignAgentToolError("invalid", value);
  return address;
}

export function designAgentTarget(address: DesignAddress, folders: readonly DesignAgentFolder[]): DesignAgentTarget {
  const [folder] = folders.filter(folder => address.path.startsWith(folder.address)).sort((a, b) => b.address.length - a.address.length);
  if (!folder) throw new DesignAgentToolError(folders.length ? "not_found" : "no_design_folder", formatDesignAddress(address));
  return { ...folder, file: address.path.slice(folder.address.length), ...(address.id === undefined ? {} : { id: address.id }) };
}
