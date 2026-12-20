# Design system

A Design folder can hold its project's design system in `design-system/`. The Design tab's Design system view reads it: an overview, every token scale with a value per theme and a usage note, type styles, component cards with a static preview, and the files. People change it by asking an agent from that view, so the folder is written by agents and read by people.

## The folder

```
design-system/
  README.md              what the system is, its principles and content rules
  tokens.json            themes, token scales, type styles, components
  preview.css            optional: styles every component preview shares
  components/<Name>/
    README.md            variants, sizes, states, what the caller provides
    preview.html         a static rendition of the component
```

`tokens.json`:

```json
{
  "name": "Acme",
  "description": "Quiet and neutral-first; colour only carries meaning.",
  "version": 1,
  "meta": {
    "paths": { "tokens": ["src/styles/tokens.css"], "docs": ["docs/design.md"] },
    "components": { "Button": "src/ui/button.tsx" }
  },
  "color": {
    "themes": [{ "id": "dark", "name": "Dark" }, { "id": "light", "name": "Light" }],
    "tokens": [
      { "name": "bg1", "value": { "dark": "#141414", "light": "#ffffff" }, "usage": "App backdrop and every pane." }
    ]
  },
  "spacing": { "note": "4px steps.", "tokens": [{ "name": "space-1", "value": "4px", "usage": "Gaps inside controls." }] },
  "type": {
    "families": { "sans": "Inter, system-ui, sans-serif" },
    "groups": [{ "name": "Chrome", "family": "sans", "styles": [
      { "name": "text-xs", "fontSize": "13px", "fontWeight": 450, "lineHeight": "18px", "usage": "Buttons and rows.", "sample": "Create pull request" }
    ] }]
  }
}
```

- Every other top-level key (`radius`, `shadow`, `fontWeight`, `controlSize`, `zIndex`, `duration`, …) is a scale with an optional `note` and `tokens`. A `value` is one string, or one per theme id; a theme with no value inherits the first theme's.
- Token names match the application's own (without `--`), so the view, the canvas and the code agree.
- Every token has a `usage` note of one line: where it is used, not what it is.
- A token may have a `group` ("Surfaces and text", "Status"); the view puts tokens under their group in file order, so keep a group's tokens together.
- `description` is one sentence the Overview shows under the name.
- `meta.paths` lists the files the system was read from; `meta.components` maps each component to its source file, or to `{ "source": "…", "kind": "Actions" }` to give it a short kind the list shows beside its name.
- A preview is HTML and CSS only. Scripts and network requests do not run, so inline SVG icons and keep shared styles in `preview.css`. `<!-- @dsCard height=150 -->` on its first line sets the card's height.

## Set up the design system

When the person asks to set up, update or change the design system, or Zeros sends "Set up the design system from this repo", do it end to end; their request is the go-ahead.

1. **Read the sources.** Find the token files and theme switch (CSS custom properties, Tailwind theme, token JSON), the type scale, the fonts and the shared UI components. Read any existing design or brand docs.
2. **Write `tokens.json`.** One scale per kind of token, colours under `color` with the application's themes. Copy values exactly as the source writes them. Write a usage note for every token from how the code uses it.
3. **Write a component folder** for each shared component that feature code is meant to reuse: a `README.md` (variants, sizes, states, what the caller provides) and a `preview.html` drawn with the system's own tokens.
4. **Write `README.md`**: a short description, principles, content rules (case, tone, status words) and anything the code enforces.
5. **Keep it in step.** When a change touches tokens or components, change the application's token files and the matching entries here together. Ask before changing application code.

Then tell the person what you wrote, what you could not tell from the code, and anything they need to decide.
