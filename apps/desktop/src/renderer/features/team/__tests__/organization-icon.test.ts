import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OrganizationIcon, organizationLogo } from "../organization-icon";
import { PERSONAL_ORGANIZATION } from "../personal-organization";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const render = (organization: Parameters<typeof OrganizationIcon>[0]["organization"]) =>
  renderToStaticMarkup(createElement(OrganizationIcon, { organization }));

describe("organization icon", () => {
  it("shows an organization's uploaded logo, with the building as its fallback", () => {
    const html = render({ id: "org-1", logo: PNG });
    expect(html).toContain("data-organization-logo");
    // Until the image decodes, the avatar shows the building in its place.
    expect(html).toContain('aria-hidden="true"');
  });

  it("keeps the building without a logo and the device icon for Local", () => {
    expect(render({ id: "org-1", logo: null })).toContain("lucide-building2");
    expect(render({ id: "org-1" })).toContain("lucide-building2");
    expect(render(PERSONAL_ORGANIZATION)).not.toContain("data-organization-logo");
  });

  it("accepts only inline raster logos, never a remote or SVG one", () => {
    expect(organizationLogo({ logo: PNG })).toBe(PNG);
    expect(organizationLogo({ logo: "data:image/webp;base64,UklGRg==" })).not.toBeNull();
    expect(organizationLogo({ logo: "https://example.test/logo.png" })).toBeNull();
    expect(organizationLogo({ logo: "data:image/svg+xml;base64,PHN2Zz4=" })).toBeNull();
    expect(organizationLogo(null)).toBeNull();
  });
});
