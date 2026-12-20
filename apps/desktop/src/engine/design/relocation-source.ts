import {
  designRelocationFlowStyles,
  designRelocationSchema,
  designRelocationStyles,
} from "@zeros/protocol/design-relocation";
import { validateDesignCssValue } from "@zeros/design-web";

export { assertDesignRelocationSource } from "@zeros/design-runtime/layer-relocation";

function admittedRelocation(input: unknown) {
  const relocation = designRelocationSchema.parse(input);
  for (const [property, value] of Object.entries(relocation.inheritedStyles)) {
    validateDesignCssValue(property, value);
    if (value.toLowerCase().includes("url("))
      throw new Error("Inherited asset references cannot be relocated safely.");
  }
  return relocation;
}

export function designRelocationRootStyles(
  input: unknown,
  sizing?: Readonly<Record<string, string | null | undefined>>,
): Record<string, string> {
  return designRelocationStyles(admittedRelocation(input), sizing);
}

/** The same admitted relocation joining a flex or grid drop slot. */
export function designRelocationFlowRootStyles(
  input: unknown,
  flow: Readonly<Record<string, string | null | undefined>>,
): Record<string, string> {
  const styles = designRelocationFlowStyles(admittedRelocation(input), flow);
  for (const [property, value] of Object.entries(styles))
    validateDesignCssValue(property, value);
  return styles;
}
