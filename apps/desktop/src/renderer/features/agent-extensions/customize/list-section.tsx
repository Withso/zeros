// A titled list shared by the MCP servers and Skills tabs
// (Set-Prop-customize-mcp, Set-Prop-customize-skills): the title, a count or
// a note on the right, then one card of rows.

import type { HTMLAttributes, ReactNode } from "react";

import { SettingsList } from "../../settings/settings-ui";

export function ListSection({ title, heading, meta, note, children, ...props }: {
  title: string;
  /** Extra content after the title (an attention dot). */
  heading?: ReactNode;
  meta?: ReactNode;
  note?: string;
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className="text-fg1 m-0 flex items-center gap-1.5 px-0.5 text-xs leading-4.5 font-medium">
        {title}
        {heading}
        {meta ? <span className="text-fg3 ml-auto text-3xxs leading-4 font-normal">{meta}</span> : null}
      </h2>
      {note ? <p className="text-fg3 m-0 -mt-1 px-0.5 text-3xxs leading-4">{note}</p> : null}
      <SettingsList {...props}>{children}</SettingsList>
    </section>
  );
}
