---
name: zeros-design
description: Author, verify and implement from Zeros Design directories — the registered folders of HTML/CSS frames that the Zeros Design tab renders on its canvas. Use for any task that creates or edits Design frames, pages, tokens, themes, style sources, components or assets, verifies a frame, or implements application code from a frame.
license: MIT
compatibility: Zeros desktop on macOS, in Local Personal and organization-owned local workspaces. Cloud v2 does not expose Design.
---

# Zeros Design

This skill explains how the Zeros Design tab works. The repository's own rules, skills and design system come first; follow them for how the design should look and use this file for where and how frames are written.

## Context

Each turn Zeros names the active Design folder, the page open in the Design tab and a verification command. When the user sends from the Design tab, the selected frames or layers are attached with their source. Read the folder's `rules.md` and `meta/canvas.json` when you need them, and read only the source you will edit. Without a registered Design folder, ask the user to create one in the Design tab; never write `meta/design.toml` yourself.

## Core

- Follow the user's request. Design work goes in the active folder and page unless the user names another; implement application code only when asked.
- New UI is a new frame. Edit an existing frame only when it is attached or the user names it. A variant is a new frame next to the original; never replace or overwrite the original.
- Write HTML/CSS in `<page.folder>/<name>.html` first, then register its unique stable ID in `meta/canvas.json` frames (kind, source, title, x, y, width, height) and append that ID to the page's frames array. Place it clear of existing frames, size the frame to its content and keep content inside its bounds.
- Keep unrelated records, bounds and IDs. Only Zeros lifecycle operations change `meta/design.toml`. Saving updates the canvas directly; never stage or commit implicitly.
- Frames run no authored JS, events, TSX or framework runtime. Link shared CSS relative to the frame. Use CSS transitions and keyframes for motion.
- Change docs, notes or other files only when the user or the project's rules ask for it.

## Authoring contract

1. **Classes** belong in a shared stylesheet or a main component's own styles. Reuse names.
2. **States** share one DOM. Use a state attribute or class.
3. **Tokens** use var(--name) for existing values.
4. **One-offs** can use inline style. Share repeated declarations through a class.
5. **Identity** preserve data-oid and component bindings.
6. **Layers** use data-name for meaningful layer names.
7. **Captured markup** mark actual external captures with `data-zd-captured`.
8. **Components** turn three repeats into a main frame with "component":"card". Declare controls in <head><template data-zd-options> with <zd-option>. Bind {{ name }}, data-zd-if or var(--zd-name). Place <zd-card> instances with option attributes and named slots. Never write `zd-style-<part>` or a visual style on an instance. Zeros evaluates the template. Keep existing components/ files, create new mains on canvas.

## Verify

Validate each frame you wrote once with the supplied command, then capture it in the default theme and look at the PNG. Capture other themes only when the user asks or the change is theme-specific. Fix what validation or the capture shows before you report.

## References for specific details

| Detail | Reference |
| --- | --- |
| Page schema, assets, advanced component options and slots | [Format](reference/format.md) |
| Layout, type and recreating a visual reference | [Craft](reference/craft.md) |
| Themes, font imports, style sources and motion tokens | [Styling](reference/styling.md) |
| Interactive states, variants and CSS motion | [States](reference/states.md) |
| Inspector edits and layer mapping | [Editor](reference/editor.md) |
| Validation diagnostics, theme captures and preview | [Verification](reference/verify.md) |
| Implement application code from a frame | [Implementation](reference/implement.md) |

## At a glance

- Frames render HTML and CSS (classes, custom properties, `@keyframes`, transitions), inline SVG, and raster images and fonts from the Design directory or a style source. Scripts, inline event handlers, JSX/TSX, iframes and network requests do not run. The full table is in `reference/format.md`.
- A directory holds up to 64 pages of up to 1,000 frames each; 12 frames stay live on the canvas and the rest show a still image (`reference/format.md`, Limits).
- Inspector edits land in the same files, mostly as declarations in the edited element's `style` attribute (`reference/editor.md`).

## Git, conflicts and concurrency

- Code and Design share one checkout, branch and index. Commit Design files with the code they belong to when the user asks for a commit.
- A Git conflict pauses the canvas until the source is resolved; repair files with normal tools and keep every ID.
- Another person or agent may be editing. Re-read before each edit, change only what the task needs, and never overwrite concurrent work.
