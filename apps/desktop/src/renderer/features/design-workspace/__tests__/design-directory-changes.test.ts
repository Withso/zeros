import { describe, expect, it } from "vitest";

import { newDesignDirectoryName } from "../design-directory-changes";

describe("the name proposed for a new Design folder", () => {
  it("is the open folder's with the next free number", () => {
    expect(newDesignDirectoryName("Site - Design", ["Site - Design"])).toBe("Site - Design 2");
    expect(newDesignDirectoryName("Site - Design 2", ["Site - Design", "Site - Design 2"])).toBe("Site - Design 3");
  });

  it("leaves out names that are taken, also by hidden folders and in another case", () => {
    expect(newDesignDirectoryName("Shop", ["Shop", "shop 2", "Shop 3"])).toBe("Shop 4");
  });

  it("only looks at folders beside the open one", () => {
    expect(newDesignDirectoryName("apps/web/Design", ["apps/web/Design", "Design 2"])).toBe("Design 2");
    expect(newDesignDirectoryName("apps/web/Design", ["apps/web/Design", "apps/web/Design 2"])).toBe("Design 3");
  });
});
