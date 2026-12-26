import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Hidden paths, told apart by whether they hold the checkout. `whole` don't,
 * `holders` do, and `around` is every entry beside the way from a holder down
 * to the checkout, for rules that can't open a folder again inside a hidden
 * one. Each path counts as given and through links.
 */
export function splitAroundCheckout(denied: readonly string[], cwd: string) {
  const checkout = forms(cwd);
  const whole: string[] = [];
  const around: string[] = [];
  const holders: string[] = [];
  for (const entry of denied) {
    const held = checkout.find(form => form !== entry && isInside(form, entry));
    if (checkout.includes(entry)) continue;
    if (!held) {
      whole.push(entry);
      continue;
    }
    holders.push(entry);
    for (let dir = entry; dir !== held;) {
      const next = path.join(dir, path.relative(dir, held).split(path.sep)[0]!);
      for (const name of list(dir)) if (path.join(dir, name) !== next) around.push(path.join(dir, name));
      dir = next;
    }
  }
  return { whole, around, holders, checkout };
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    // What can't be listed can't be hidden, so no session starts.
    if (/^(ENOENT|ENOTDIR)$/.test((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

/** A path as given and through links. */
export function forms(entry: string): string[] {
  const resolved = path.resolve(entry);
  try {
    return [...new Set([resolved, realpathSync.native(resolved)])];
  } catch {
    return [resolved];
  }
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
