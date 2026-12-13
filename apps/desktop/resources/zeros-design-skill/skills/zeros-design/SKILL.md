---
name: zeros-design
description: Author, verify and implement from Zeros Design directories — the registered folders of HTML/CSS frames that the Zeros Design tab renders on its canvas. Use for any task that creates or edits Design frames, pages, tokens, themes, style sources, components or assets, verifies a frame, or implements application code from a frame.
license: MIT
compatibility: Zeros desktop on macOS, in Local Personal and organization-owned local workspaces. Cloud v2 does not expose Design.
---

# Zeros Design

The Zeros Design tab is a canvas over a folder of HTML and CSS files in this repository. People and agents edit the same files: saving a file updates the canvas, and nothing is copied, exported or committed on its own. How a design should look comes from the project, from its design system, its own skills and the folder's `rules.md`. This file explains the medium those designs live in.

## The folder and its pages

`meta/design.toml` registers a Design folder; Zeros writes it when someone creates the folder in the Design tab. `meta/canvas.json` is the canvas itself: its pages, and for each frame a stable ID, its source file, title, position and size, together with notes, link cards, live pages, themes and style sources. Every page has a folder that holds its frames. Something is on the canvas only when `canvas.json` lists it, so a frame is an HTML file plus its record in one page's `frames`.

## Frames

A frame is an artboard: one HTML file rendered at its canvas size. HTML and CSS render, including classes, custom properties, `@keyframes`, transitions, inline SVG and local images and fonts. Scripts, event handlers, JSX/TSX, iframes and network requests do not run. Frame IDs and layer `data-oid` values are identities that selection, comments and people's edits attach to, so they survive changes to the markup.

## Styles

Style lives in three places, and the properties panel shows each one differently.

- **Tokens** are the custom properties in `tokens.css` or a style source; themes give them other values (`[data-zd-theme="dark"]`). A value written as `var(--token)` appears as that token in the panel and follows the theme. A literal that equals a token appears as a plain value.
- **Shared classes** in the folder's stylesheets or a style source are the style library. The panel lists them under "Styled by", and changing one changes every frame that uses it. A class defined inside one frame is not part of the library, so the panel cannot attribute it and the checks report it.
- **A layer's own `style` attribute** holds one-off values. It is also where people's properties panel edits land, so the values in it are often a person's work.

## Components

A component is a main frame whose canvas record names it (`"component": "card"`). The main's `<template data-zd-options>` declares options, which the inspector shows as Controls; Zeros evaluates the template itself (`{{ name }}`, `data-zd-if`, `data-zd-for`, `var(--zd-name)`), so a component is still HTML and CSS. Other frames place instances such as `<zd-card heading="Plans">`. An instance follows its main: people change only its controls, slots, size and position, so whatever should differ between instances is an option. Variants are named sets of option values, states such as hover or disabled are variants with `zd-state`, and slots take an instance's children. Markup that repeats across frames is what components are for.

## Layers

The Layers panel shows each frame's element tree, named by `data-name`. Markup captured from a real site or app carries `data-zd-captured` on its root, so its classes are not read as this project's vocabulary.

## People, Git and checks

People may be editing the canvas while an agent works, and their edits write to the same files. Changes show in the Changes tab, and saving never stages or commits. A Git conflict pauses the canvas until the files are resolved.

Each turn Zeros names the active folder, the page open in the Design tab and a verification command. A message sent from the Design tab carries the selected frames or layers. `design validate` runs the authoring checks: classes defined in a frame, literals that match a token, repeated inline styles and repeated markup. After a frame renders, the canvas also reports contrast, overflow and spacing. `design capture` renders a PNG and `design preview` serves the frame over HTTP.

## References for specific details

| Topic | Page |
| --- | --- |
| Page and frame records, assets, components, options, slots, limits | [`reference/format.md`](reference/format.md) |
| Layout, type, recreating a reference | [`reference/craft.md`](reference/craft.md) |
| Tokens, themes, fonts, style sources, tidying hand edits | [`reference/styling.md`](reference/styling.md) |
| The design-system folder and setting it up from the repo | [`reference/design-system.md`](reference/design-system.md) |
| States and variants | [`reference/states.md`](reference/states.md) |
| What the inspector writes and how markup appears in it | [`reference/editor.md`](reference/editor.md) |
| Checks, captures and preview | [`reference/verify.md`](reference/verify.md) |
| Implementing application code from a frame | [`reference/implement.md`](reference/implement.md) |
