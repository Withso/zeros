const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

/** Where a link in a text leads in the finished page. Only the `href` of an
 * HTML `a` may hold a web address: a browser loads nothing for it by itself,
 * and `sanitizeDesignFrameMarkup` keeps it out of what a design shows. */
export function isDesignLinkAddress(value: string): boolean {
  // Browsers drop some of these characters or read them as others, and text
  // direction marks make an address look like another one.
  if (value.length > 2_048 || /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (/^mailto:[^@?]+@[^@?]+(?:\?|$)/i.test(value) || /^tel:\+?[\d().-]+$/i.test(value)) return true;
  if (!/^https?:\/\/[^/?#]/i.test(value) || !URL.canParse(value)) return false;
  const { hostname, username, password } = new URL(value);
  return hostname !== "" && username === "" && password === "";
}

export function isDesignTextLink(
  element: { tagName: string; namespaceURI: string },
  attribute: { name: string; prefix?: string; value: string },
): boolean {
  return attribute.name === "href" && !attribute.prefix && element.tagName === "a" &&
    element.namespaceURI === HTML_NAMESPACE && isDesignLinkAddress(attribute.value);
}
