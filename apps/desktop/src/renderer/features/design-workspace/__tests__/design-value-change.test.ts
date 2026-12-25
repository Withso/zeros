import { describe, expect, it } from "vitest";

import { observeDesignValueChange, tellDesignValueChange } from "../design-value-change";

describe("design value change", () => {
  it("reaches the listeners of its own workspace until they stop", () => {
    const heard: string[] = [];
    const stop = observeDesignValueChange("a", (change) => heard.push(`a ${change}`));
    const stopOther = observeDesignValueChange("b", (change) => heard.push(`b ${change}`));
    tellDesignValueChange("a", "tried");
    tellDesignValueChange("a", "settled");
    tellDesignValueChange("c", "tried");
    stop();
    tellDesignValueChange("a", "tried");
    tellDesignValueChange("b", "tried");
    stopOther();
    tellDesignValueChange("b", "settled");
    expect(heard).toEqual(["a tried", "a settled", "b tried"]);
  });

  it("lets a listener stop itself while it hears a change", () => {
    const heard: string[] = [];
    const stop = observeDesignValueChange("a", () => { heard.push("first"); stop(); });
    const stopSecond = observeDesignValueChange("a", () => heard.push("second"));
    tellDesignValueChange("a", "tried");
    tellDesignValueChange("a", "tried");
    stopSecond();
    expect(heard).toEqual(["first", "second", "second"]);
  });
});
