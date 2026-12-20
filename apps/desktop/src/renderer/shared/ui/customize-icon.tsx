import type { SVGProps } from "react";

/** Customize's glyph, as Arun drew it (17 Dec): three squares and a plus.
 *  Customize in the rail, tab strip and palette and the composer's Tools
 *  trigger share it. It fills with `currentColor` and takes its size from the
 *  caller like the Lucide icons beside it; `strokeWidth` is accepted so it
 *  drops in where a Lucide icon was, and ignored because the glyph is filled. */
export function CustomizeIcon({ strokeWidth: _strokeWidth, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      data-customize-icon=""
      {...props}
    >
      <path d="M2 3.5C2 2.67157 2.67157 2 3.5 2H5.5C6.32843 2 7 2.67157 7 3.5V5.5C7 6.32843 6.32843 7 5.5 7H3.5C2.67157 7 2 6.32843 2 5.5V3.5Z" />
      <path d="M2 10.5C2 9.67157 2.67157 9 3.5 9H5.5C6.32843 9 7 9.67157 7 10.5V12.5C7 13.3284 6.32843 14 5.5 14H3.5C2.67157 14 2 13.3284 2 12.5V10.5Z" />
      <path d="M9 10.5C9 9.67157 9.67157 9 10.5 9H12.5C13.3284 9 14 9.67157 14 10.5V12.5C14 13.3284 13.3284 14 12.5 14H10.5C9.67157 14 9 13.3284 9 12.5V10.5Z" />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M11.5 2C11.8287 2 12.0952 2.2665 12.0952 2.59524V3.90476H13.4048C13.7335 3.90476 14 4.17126 14 4.5C14 4.82874 13.7335 5.09524 13.4048 5.09524H12.0952V6.40476C12.0952 6.7335 11.8287 7 11.5 7C11.1713 7 10.9048 6.7335 10.9048 6.40476V5.09524H9.59524C9.2665 5.09524 9 4.82874 9 4.5C9 4.17126 9.2665 3.90476 9.59524 3.90476H10.9048V2.59524C10.9048 2.2665 11.1713 2 11.5 2Z"
      />
    </svg>
  );
}
