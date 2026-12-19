import { realpath } from "node:fs/promises";
import { lastGoodDesignComponentRender, rememberDesignComponentRender } from "./component-last-good";
import { designComponentRegistry } from "./component-registry";
import { designDirectoryNameFor } from "./directory-registry";
import { readSharedCanvasContext } from "./document-storage";
import { diagnoseSafeRegularFile, readSafeRegularFile } from "./safe-files";
import * as runtime from "@zeros/design-runtime/components";

export * from "@zeros/design-runtime/components";

export const componentHost: runtime.ComponentHost = {
  realpath: path => realpath(path), designDirectoryNameFor, readSafeRegularFile, diagnoseSafeRegularFile,
  rememberDesignComponentRender: (root, file, html) => rememberDesignComponentRender(root, file, html),
  lastGoodDesignComponentRender: (root, file) => lastGoodDesignComponentRender(root, file),
  registry: async root => designComponentRegistry((await readSharedCanvasContext(root)).canvas).files,
};
export const expandDesignComponents = runtime.expandDesignComponents.bind(null, componentHost);
export const expandDesignComponentsHtml = runtime.expandDesignComponentsHtml.bind(null, componentHost);
export const expandDesignComponentsForRender = runtime.expandDesignComponentsForRender.bind(null, componentHost);
