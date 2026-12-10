# Symbols Nerd Font Mono: upstream terms

The desktop terminal bundles `SymbolsNerdFontMono-Regular` from the
[Nerd Fonts](https://github.com/ryanoasis/nerd-fonts) release `v3.5.1`
(`NerdFontsSymbolsOnly.zip`, SHA-256
`fdca3682534f6f65e1ccb2345b0362ccf67d9b8eca7c8025330946e93e2473bc`, matching
the release's `SHA-256.txt`). The TTF
(`fe471e538392f51910faab985fa8e192a39dd3426125edd15b71b3680df0e749`) was
converted to WOFF2 with fontTools without changing glyphs, metrics or names;
the result is
`apps/desktop/src/renderer/shell/terminal/fonts/SymbolsNerdFontMono-Regular.woff2`
(`5ac11478d22777fb369330c42281d3f69891877d9e89b3743fa2ef90857b2e80`).

Nerd Fonts publishes the Symbols Only font under the MIT License (`LICENSE`,
copied from the release archive). The font collects these icon sets, each
under its own terms. The table follows the release README; each file here is
the unmodified license text from the Nerd Fonts source tree at `v3.5.1`
(`src/glyphs/`) or, where that tree has none, from the upstream project.

| Icon set | Upstream version | License | File |
| --- | --- | --- | --- |
| Codicons | 0.0.45 | CC-BY-4.0 | `LICENSE.codicons` |
| Devicons | 2.17.0 | MIT | `LICENSE.devicons` |
| extraglyphs (Hack) | - | MIT | `LICENSE.hack` |
| Font Awesome | 6.5.1 | CC-BY-4.0 (icons); OFL-1.1 (font files) | `LICENSE.font-awesome` |
| Font Awesome Extension | 0.0.3 | MIT | `LICENSE.font-awesome-extension` |
| Font Logos | 1.3.0 | Unlicense | `LICENSE.font-logos` |
| Material Design Icons | Oct 6, 2022 | Apache-2.0 | `LICENSE.material-design`, `LICENSE.Apache-2.0` |
| Octicons | 18.3.0 | MIT | `LICENSE.octicons` |
| Seti UI and Nerd Fonts originals | 0.8.1 | MIT | `LICENSE.seti-ui` |
| Pomicons | 1.001 | OFL-1.1, Reserved Font Name "Pomicons" | `LICENSE.pomicons` |
| Powerline Extra Symbols | 1.200 | MIT | `LICENSE.powerline-extra` |
| Powerline Symbols | 1.000 | MIT | `LICENSE.powerline-symbols` |
| IEC Power Symbols | Feb 2015 | MIT | `LICENSE.iec-power-symbols` |
| Weather Icons | 2.0.10 | OFL-1.1 | `OFL.weather-icons` |

Modifications: Nerd Fonts adapted these icons when building the font. It
rescaled them to the font's cell and moved them to its own code points. Zeros
changed only the container format, as described above.

The bundled font is named "Symbols Nerd Font Mono" and uses no reserved font
name. Brand icons remain trademarks of their owners; Zeros shows them only as
the glyphs a terminal program prints.
