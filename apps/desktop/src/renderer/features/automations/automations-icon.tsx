import type { SVGProps } from "react";

/** Automations: a clock whose last quarter is still to come. Takes its color and size like a Lucide icon. */
export function AutomationsIcon({ strokeWidth = 1.5, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 3a9 9 0 1 0 9 9" />
      <path d="M12 7.5V12h4.5" />
      <path d="M16.5 4.2h.01M19.8 7.5h.01" strokeWidth={Number(strokeWidth) * 1.5} />
    </svg>
  );
}
