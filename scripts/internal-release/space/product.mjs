// The host's own code for closed spaces, as it ships. It is TypeScript without endings in its imports, which Node reads once it knows that.
import { registerHooks } from "node:module";

registerHooks({ resolve(name, from, next) {
  try { return next(name, from); } catch (error) {
    if (!/^\.\.?\/.*\/?[^./]+$/.test(name)) throw error;
    return next(name + ".ts", from);
  }
} });
const at = name => import(new URL(`../../../apps/desktop/src/engine/host/${name}.ts`, import.meta.url).href);
export const [door, groups, space, watch, spaces] = await Promise.all(["space/door", "space/groups", "space/space", "space/watch", "spaces"].map(at));
