# Render light mode in a harness with `data-theme="light"`

**Symptom.** A temporary renderer harness captured "light" screenshots that
were dark, although the page had no `dark` class and Playwright asked for a
light colour scheme.

**Cause.** `styles/semantic-tokens.css` defines dark values by default and
switches to light only under `[data-theme="light"]`. Neither the `prefers-color-scheme`
media query nor removing a `dark` class selects light.

**Rule.** For a light capture, set `document.documentElement.dataset.theme = "light"`
(or `<html data-theme="light">`) before rendering; leave it unset for dark.
Compare computed token colours, not the screenshot, before concluding two
controls differ: a hovered trigger reads `fg1` while the mouse rests on it.

**Target.** `agents/zstack/playbooks/ui-design.md`, the light/dark capture step.
