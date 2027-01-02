# Third-party notices

The repository-owned Zeros source is distributed under the MIT License in
[`LICENSE`](LICENSE). Dependencies, generated code, fonts, and bundled runtimes
remain subject to their respective authors' licenses and terms.

[`THIRD-PARTY-LICENSES.txt`](THIRD-PARTY-LICENSES.txt) is the distributable,
machine-generated inventory for the locked root workspace, control-plane, and
standalone marketing production graphs. It contains each resolved
package/version, its declared license, attribution metadata, and deduplicated
license and NOTICE text. Generation first hydrates both independent pnpm
lockfiles; `pnpm check:licenses` rejects graph or bundle drift in CI and release
workflows. The web assembler publishes this notice, the repository license, and
the generated bundle with the Cloudflare Pages artifact.

## Noise protocol

The protocol package adapts the TypeScript cipher, nonce, symmetric state,
handshake helpers and JavaScript primitives from [@libp2p/noise 17.0.13](https://github.com/libp2p/js-libp2p/tree/63d7793a20736215101ecf0449e9cc721844826b/packages/connection-encrypter-noise)
(Apache-2.0 OR MIT). The [vendored files](packages/protocol/src/crypto/noise/vendor)
include both license texts and a source manifest. The NK pattern and relay
policy are maintained separately.

The conformance tests extract the public NK test vectors from
[Snow 043f45f2](https://github.com/mcginty/snow/tree/043f45f2c68194f9ff03b7bf940e60c3b7df44c1/tests/vectors)
([Apache-2.0](third_party/noise-snow/LICENSE-APACHE)) and
[Cacophony 8ee9d41e](https://github.com/haskell-cryptography/cacophony/tree/8ee9d41e34a1a596cfa3ab12aa4069ff87dc1247/vectors)
([Unlicense](third_party/noise-cacophony/LICENSE)).

## iOS chat cache

The iOS app uses [GRDB.swift](https://github.com/groue/GRDB.swift) under the MIT
license. Its [acknowledgement](apps/ios/App/Acknowledgements.txt) ships in the app
bundle. Swift packages are not included in the pnpm license inventory.

## Android app

The Android app uses Kotlin, AndroidX and Jetpack Compose libraries under the
Apache License 2.0. `apps/android/gradle/wrapper/gradle-wrapper.jar` and the
`gradlew` scripts come from [Gradle](https://github.com/gradle/gradle) under the
same license. Gradle packages are not included in the pnpm license inventory.

It reads Markdown with [commonmark-java](https://github.com/commonmark/commonmark-java)
0.33.0 (BSD-2-Clause) and its [autolink-java](https://github.com/robinst/autolink-java)
0.12.0 (MIT). Signatures and key agreement use
[Tink Android](https://github.com/tink-crypto/tink-java) 1.24.0 (Apache-2.0).
All three [license texts](apps/android/core/src/main/resources/licenses) ship in
the app.

## Release-blocking vendor terms

The desktop application currently depends on and packages runtime components
whose publishers do **not** grant an open-source license in their npm archives:

| Component                                                 | Published terms                                                                                                                              | Release requirement                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@anthropic-ai/claude-agent-sdk` and its platform runtime | © Anthropic PBC; all rights reserved; use is subject to [Anthropic's legal agreements](https://code.claude.com/docs/en/legal-and-compliance) | Obtain written confirmation that Zeros may redistribute the runtime. Anthropic's current guidance also requires third-party products to use API-key authentication and prohibits offering Claude.ai subscription login on users' behalf; remove that flow or obtain explicit authorization. |
| `@cursor/sdk` and its platform runtime                    | © Anysphere Inc.; all rights reserved; use is subject to [Cursor's Terms of Service](https://cursor.com/terms-of-service)                    | Obtain written redistribution and authentication authorization, or remove the bundled runtime before public distribution.                                                                                                                                                                   |

Their exact package license files are reproduced in
`THIRD-PARTY-LICENSES.txt`. The repository's MIT license does not override
these terms. A public source repository and a redistributable binary are
separate legal questions; do not publish a release until the project owner and
qualified counsel have closed both items.

Platform-specific optional packages use the same vendor terms as their parent
SDK. The macOS arm64 release currently stages the matching Claude and Codex
runtimes and resolves the matching Cursor runtime during packaging. Codex is
Apache-2.0 and therefore not release-blocking, but it is redistributed and is
inventoried accordingly.

## Design CSS selectors

Design uses [postcss-selector-parser](https://github.com/postcss/postcss-selector-parser)
to distinguish interaction states from default selectors when editing authored CSS.
Its MIT license is included in `THIRD-PARTY-LICENSES.txt`.

## Desktop engine runtime

The desktop engine executable embeds [Bun 1.4.5](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5).
Bun is MIT-licensed. Its JavaScriptCore runtime and other linked libraries
carry additional terms. The generated license bundle includes Bun's upstream
[license, linked-library notices and relinking instructions](third_party/bun/LICENSE.md).

## Child process spawning

The desktop and control-plane dependency graphs include [cross-spawn](https://github.com/moxystudio/node-cross-spawn)
7.1.2 under the MIT license. Its copyright and license text are included in
`THIRD-PARTY-LICENSES.txt`.

## WebSocket transport

The root workspace and standalone control-plane dependency graphs resolve
[`ws` 8.23.4](https://github.com/websockets/ws) under the MIT license. The
desktop engine, Cloud worker, and control plane use it for WebSocket transport.
Its copyright and license text are included in `THIRD-PARTY-LICENSES.txt`.

## Desktop build tooling

Electron rebuild and packaging use [node-tar](https://github.com/isaacs/node-tar)
8.1.0 (BlueOak-1.0.0). The patch to [node-gyp](https://github.com/nodejs/node-gyp)
12.3.0 (MIT) finishes downloading and hashing the headers archive before passing
the file to tar for extraction.

## Native cloud SSH transport

- **Component:** [`ssh2`](https://github.com/mscdex/ssh2), pinned to `1.17.0` in
  the root production dependency graph.
- **License:** MIT, Copyright Brian White. Its license and dependency notices
  are retained in `THIRD-PARTY-LICENSES.txt`.
- **Use:** SSH protocol handling in the unprivileged cloud workload process.
  Zeros owns workspace admission, short access leases and runtime placement.
  This dependency does not supply provider or Unix administrator access.

The reviewed `patches/ssh2@1.17.0.patch` preserves leading zero bytes in
fixed-width Ed25519 public keys during OpenSSH encoding. A deterministic
regression test covers that dependency change.

## Diff and code views

- **Component:** [`@pierre/diffs`](https://diffs.com), pinned to `1.4.1` in the
  root production dependency graph.
- **License:** Apache-2.0. Its license is retained in `THIRD-PARTY-LICENSES.txt`.
- **Use:** the Changes, Files Diff view and chat diff renderers and the
  editable Diff view.

The reviewed `patches/@pierre__diffs@1.4.1.patch` changes its editor's
selection handling: a line-number drag keeps its whole-line selection, a new
primary-button selection inside a removed line replaces the previous one
(right-click keeps it for Copy), and an editable line-number selection leaves
removed-text mode so Cut edits the file. Browser regression tests cover each
change.

## Editor Vim keybindings

- **Components:** [`@replit/codemirror-vim`](https://github.com/replit/codemirror-vim)
  `6.4.0` and its `@replit/codemirror-vim-core` `0.1.0`, in the root
  production dependency graph.
- **License:** MIT, Copyright Marijn Haverbeke and others (a port of the
  CodeMirror 5 Vim mode). Their license is retained in
  `THIRD-PARTY-LICENSES.txt`.
- **Use:** the Files tab source editor's optional Vim keybindings, loaded only
  when a person chooses Vim in File options. Unmodified.

## Generated and vendored code

### Recorded Design canvas (CanvasKit)

- **Component:** [CanvasKit](https://skia.org/docs/user/modules/canvaskit/)
  0.42.0, Skia's WebAssembly build (BSD-3-Clause). The internal recorded
  Design canvas replays recorded frames with it.
- **Build:** `apps/desktop/src/renderer/features/design-workspace/gpu/canvaskit/`
  holds a build from Skia `canvaskit/0.42.0` with one Zeros patch
  (`zeros-design.patch`): shared and externalized typefaces. The directory has
  its reproducible `build.sh`, provenance README and SHA-256 pins. The
  unpatched build is byte-identical to the published npm `canvaskit-wasm@0.42.0`.
  That npm package is also a dependency; its own license is in the generated
  bundle.
- **Linked libraries:** the module statically links FreeType (FTL), HarfBuzz,
  ICU, libjpeg-turbo, libpng, libwebp, Wuffs, brotli, zlib, PartitionAlloc and
  the Emscripten runtime. Their unmodified upstream terms, at the revisions
  Skia pins, are in [`third_party/canvaskit/`](third_party/canvaskit) and
  reproduced in `THIRD-PARTY-LICENSES.txt`.

### Recorded Design canvas test fixture (Liberation Serif)

- **Component:** Liberation Serif Regular 2.1.5, unmodified. Licensed under the
  SIL Open Font License 1.1, with the Reserved Font Name "Liberation".
- **Use:** a test fixture only; it never ships.
  `apps/desktop/src/renderer/features/design-workspace/__tests__/fixtures/chromium-150-recording/`
  holds a real Chromium 150 recording whose text uses this font. The README
  there records the provenance of both files.
- **Terms:** [`third_party/liberation-fonts/LICENSE`](third_party/liberation-fonts/LICENSE),
  with the Google Corporation and Red Hat, Inc. copyright notices.

### File document previews

- **PDF:** [`pdfjs-dist` 6.4.299](https://github.com/mozilla/pdf.js), Apache-2.0,
  including its worker and viewer stylesheet. CMaps, fallback fonts and image
  decoders are bundled locally; previews do not use an external document service.
  The unmodified assets carry Adobe, PDFium/Foxit, Liberation, OpenJPEG, JBIG2
  and QCMS terms. All accompanying notices are included in
  `THIRD-PARTY-LICENSES.txt`, including Liberation's GPL-2.0 font exceptions.
  Corresponding font sources and provenance are maintained in the upstream
  [standard fonts directory](https://github.com/mozilla/pdf.js/tree/v6.4.299/external/standard_fonts).
- **Word:** [`docx-preview` 0.4.1](https://github.com/VolodymyrBaydalka/docxjs),
  Apache-2.0. Its JSZip dependency is used under the MIT option. Rendered
  document content is sanitized with the existing DOMPurify dependency and
  shown in a scriptless, isolated frame.

### Cloud language servers

- **Components:** `typescript-language-server` 5.1.3 (Apache-2.0), the locked
  TypeScript 5.9.3 compiler/server (Apache-2.0), and `pyright` 1.1.414 (MIT).
- **Use:** immutable JavaScript/TypeScript and Python analysis executables in
  the Linux cloud image. Zeros owns typed requests, actor admission and process
  retirement; project-supplied executables are never selected as the server.
- **Sources:** [TypeScript Language Server](https://github.com/typescript-language-server/typescript-language-server),
  [TypeScript](https://github.com/microsoft/TypeScript), and
  [Pyright](https://github.com/microsoft/pyright). Their published license and
  NOTICE files are retained in `THIRD-PARTY-LICENSES.txt`.

### Codex app-server protocol bindings

- **Path:** `apps/desktop/src/engine/agents/adapters/codex/generated/`
- **Source:** [OpenAI Codex](https://github.com/openai/codex), pinned by
  `package.json#codexProtocolVersion` and the generated `.version` file.
- **License:** Apache-2.0. Exact upstream `LICENSE` and `NOTICE` files are stored
  beside the generated output and copied again into the generated bundle.
- **Generation:** `scripts/codegen-codex.mjs` exports the protocol types from
  the pinned upstream tag. Generated files are not hand-edited.

The upstream generator uses `ts-rs`, which is dual MIT/Apache-2.0. The Codex
NOTICE also records code derived from Ratatui under MIT.

### Codex native runtime

- **Path:** `Contents/Resources/codex-runtime/` in the packaged macOS app.
- **Source:** the `@openai/codex-darwin-arm64` platform package, which npm
  publishes as an alias of `@openai/codex@<version>-darwin-arm64`.
- **Staging:** `scripts/stage-codex-cli.mjs` copies the whole vendor target
  (main binary, code-mode host, vendored ripgrep, resources) at `beforePack`;
  `scripts/check-packaging-paths.mjs` fails the build if that staging or its
  `extraResources` entries go missing.
- **License:** Apache-2.0. Because these binaries are redistributed, the
  generated bundle records the platform package as its own inventory entry and
  attaches the upstream `LICENSE` and `NOTICE` (Apache-2.0 §4(d)) to it.

### UI component source

- **shadcn/ui:** Files under
  `apps/desktop/src/renderer/shared/ui/primitives/` include adapted component
  patterns from [shadcn/ui](https://github.com/shadcn-ui/ui), copyright 2023
  shadcn, under MIT. Zeros modifies and maintains its local copies; the
  upstream license is preserved at [`third_party/shadcn-ui/LICENSE`](third_party/shadcn-ui/LICENSE).
- **AI Elements:** Chat primitives under
  `apps/desktop/src/renderer/shared/ui/primitives/elements/` include source
  adapted from [AI Elements 1.9.0](https://github.com/vercel/ai-elements/tree/ai-elements%401.9.0),
  copyright 2023 Vercel, Inc., under Apache-2.0. Modified files identify their
  provenance in their source headers. The full license is preserved at
  [`third_party/ai-elements/LICENSE`](third_party/ai-elements/LICENSE).
- **Phosphor Icons:** The keyboard-shortcut glyphs in
  `apps/desktop/src/renderer/shared/ui/primitives/key-glyphs.tsx` (⌘ ⌥ ⇧ ⌃ ↵ ⌫
  and the arrows) are the unmodified Bold-weight paths of
  `@phosphor-icons/core@2.1.1` (`assets/bold/*-bold.svg`), copyright 2023
  Phosphor Icons, under MIT. The license is preserved at
  [`third_party/phosphor-icons/LICENSE`](third_party/phosphor-icons/LICENSE).

### Terminal icon font

- **Component:** Symbols Nerd Font Mono from the
  [Nerd Fonts](https://github.com/ryanoasis/nerd-fonts) `v3.5.1` release,
  converted to WOFF2 without changing its glyphs, metrics or names. Nerd Fonts
  adapted the upstream icons (rescaled and moved to its own code points).
- **Use:** the last fallback in the desktop terminal's font stack, for the
  prompt-theme icons no earlier font draws. Vite bundles it into the
  renderer; it is never fetched over the network.
- **License:** the font is MIT. Its icon sets keep their own terms: MIT,
  CC-BY-4.0 (Codicons and Font Awesome icons), Apache-2.0 (Material Design
  Icons), OFL-1.1 (Pomicons, Weather Icons) and the Unlicense (Font Logos).
  The release checksum, per-set versions and every license text are in
  [`third_party/nerd-fonts/`](third_party/nerd-fonts) and reproduced in
  `THIRD-PARTY-LICENSES.txt`. Brand icons remain trademarks of their owners.

### Lucide icon paths

- **Marketing path:** `apps/marketing/src/home/markup.ts` inlines SVG path
  data from [Lucide](https://lucide.dev) icons for the homepage product
  previews. Lucide is ISC licensed (with portions MIT, from Feather); the
  `lucide-react` license text is reproduced in the generated bundle.
- **iOS path:** `apps/ios/App/Assets.xcassets/lucide-*.symbolset` and the
  `z-archived` and `z-tool-*` symbols are generated by
  `apps/ios/Tools/lucide-symbols.py` from `lucide-react@1.17.0` (the desktop's
  pinned version): the strokes are outlined into symbol weights without
  changing the drawings. The app bundle ships the Lucide license in
  [`apps/ios/App/Acknowledgements.txt`](apps/ios/App/Acknowledgements.txt).
  The generator uses [picosvg](https://github.com/googlefonts/picosvg)
  (Apache-2.0) at development time only.

### Agent integration marks

- **Desktop path:** `apps/desktop/src/assets/agents/*.svg`
- **Marketing path:** `apps/marketing/public/agents/*.svg`; the homepage
  inlines the same paths in `apps/marketing/src/home/markup.ts`
- **Lobe Icons source:** The desktop set and the marketing Claude and Codex
  files come from `@lobehub/icons-static-svg@1.94.0`, published by
  [Lobe Icons](https://github.com/lobehub/lobe-icons). The desktop and
  marketing `codex.svg` use upstream `codex.svg`, and the desktop
  `codex-color.svg` fills that same upstream path with the Codex app mark's
  gradient; marketing uses upstream `claude-color.svg` for Claude. The desktop
  Antigravity mark uses upstream `antigravity.svg`.
- **Lobe Icons license:** MIT. The exact license is preserved at
  [`third_party/lobe-icons/LICENSE`](third_party/lobe-icons/LICENSE).
- **Cursor marketing source:** `apps/marketing/public/agents/cursor.svg` is
  Cursor's `CUBE_2D_DARK.svg` from its
  [official brand-assets archive](https://cursor.com/en-US/brand). Cursor does
  not publish that asset under an open-source license; its use remains subject
  to Cursor's brand guidance and trademark rights.
- **Detailed provenance:** File mappings and checksums are maintained in
  [`apps/marketing/public/agents/README.md`](apps/marketing/public/agents/README.md).

Product names and marks remain the property of their respective owners and do
not imply sponsorship or endorsement. Confirm each use against current brand
rules before public distribution; use plain product text if approval is not
available.

## Components with additional notice considerations

- **Electron:** MIT. Electron embeds Chromium and Node.js; packaged Electron
  distributions carry Electron's `LICENSE` and Chromium's generated
  `LICENSES.chromium.html` in addition to this bundle.
- **DOMPurify:** dual MPL-2.0 or Apache-2.0. Zeros elects the Apache-2.0 option
  for distribution; the upstream dual-license file is reproduced unchanged.
- **Geist and Geist Mono fonts:** OFL-1.1. The font license text is included in
  the generated bundle.
- **`@pierre/trees`:** Apache-2.0 and an upstream NOTICE file. Both are included
  in the generated bundle.
- **fsevents (macOS desktop):** MIT. `pyright` installs this file watcher as a
  darwin-only optional dependency, so only a macOS host installs it and packs
  it into the app. The unmodified `LICENSE` from the `fsevents@2.3.3` archive,
  whose integrity matches `pnpm-lock.yaml`, is stored at
  [`third_party/fsevents/LICENSE`](third_party/fsevents/LICENSE) so every host
  reproduces it in the generated bundle.
- **Cua computer-use driver (macOS desktop):** `@trycua/cua-driver` (MIT) and
  its darwin-arm64 runtime archive (MIT AND MPL-2.0) power the native
  Computer use feature. The runtime's `cua_driver_node_runtime.node` derives
  from `uniffi-bindgen-react-native` under MPL-2.0; the archive's
  `node-runtime-NOTICE.md` points at the release tag carrying its
  corresponding source (MPL-2.0 §3.2). The exact NOTICE plus reviewed MPL-2.0
  and MIT texts are stored at
  [`third_party/trycua-cua-driver/`](third_party/trycua-cua-driver) so every
  host reproduces them in the generated bundle. The driver's `@ubjs/core`,
  `@ubjs/node`, and `@ubjs/node-darwin-arm64` dependencies are MPL-2.0 and
  omit standalone license files; the reviewed canonical copy at
  [`third_party/mpl-2.0/LICENSE`](third_party/mpl-2.0/LICENSE) is reproduced
  for each of them.
- **AXe iOS Simulator tool (macOS desktop):** AXe 1.8.0 (MIT,
  https://github.com/cameroncooke/AXe) streams simulator screens and sends
  the user's input for the iOS Simulator tab. It is not an npm package:
  `scripts/stage-axe.mjs` downloads the pinned release archive by SHA-256,
  removes x86_64 slices and re-verifies its Developer ID signatures. The
  archive also carries Meta's idb frameworks (MIT), and `axe` statically links
  Apple's swift-argument-parser 1.5.0 (Apache-2.0 with the Swift Runtime
  Library Exception). Zeros' own `zeros-simulator-hid`, built beside it,
  links those idb frameworks at run time and copies none of their code. The
  exact upstream texts and a provenance note are stored at
  [`third_party/axe/`](third_party/axe) and reproduced in the generated
  bundle.
- **agent-device (macOS desktop):** `agent-device` 0.21.26 (MIT, Callstack,
  https://github.com/callstack/agent-device) performs agents' touch, text and
  app actions on iOS simulators and Android virtual devices, and turns iOS
  simulators. It ships unpacked so Electron's Node can run it and Xcode can
  build its XCTest runner from the project inside the package. The package
  also carries two small Android helper apps it builds itself, an input
  method and a snapshot helper, which it installs on an Android device while
  an agent uses it. Its simulator accessibility bridge adapts code from
  Meta's idb (MIT); that notice, `apple/snapshot-bridge/LICENSE.idb`, is
  reproduced in the generated bundle with the package's own `LICENSE`.
- **Simulator device frames (macOS desktop):** the Simulator tab reads device
  frames from the user's own Xcode (`/Library/Developer/DeviceKit`) and
  Android Studio (its `device-art-resources`, Apache-2.0). Zeros converts
  them on the Mac and never bundles, commits or uploads them, so neither is
  redistributed; without them the tab draws its own frame. The Android setup
  screen carries the "Android and Android Studio are trademarks of Google
  LLC." attribution.

### Cloud Design capture

`playwright-core` 1.59.1 is Apache-2.0 and is included in the generated runtime
inventory. The cloud validation image installs its matching Chromium revision
in `/opt/zeros/design-browsers`. Preserve the downloaded browser's license and
third-party credits files when producing or distributing that image. This
browser is a cloud image dependency; desktop Design capture uses Electron.

### Standalone internal host

The offline host installer built with `--standalone` includes the build
platform's official Node.js 24 executable (MIT and bundled third-party
terms). The installer and installed host contain its complete upstream
`LICENSE` as `NODE-LICENSE`. Their signed `bootstrap.json` records the
platform, architecture and SHA-256 digests of the runtime and license.

### Linux runtime archive

The Cloud v2 runtime builder also ships Node.js 22.23.1 (MIT and bundled
third-party terms) from the official linux-x64 archive, verified against the
release's SHASUMS256.txt. Its complete upstream `LICENSE` and archive provenance
are preserved in `lib/node/` in each runtime. The same archive includes the
Playwright-pinned Chromium headless-shell and FFmpeg assets with their upstream
notices and credits, including `LICENSE.headless_shell` and `ABOUT`. Historical
archives also include headed Chromium and its Widevine license files. New
archives omit that unused browser; all notices for the selected assets remain.

The Linux archive has a separate, generated `worker/runtime-dependencies.json`
inventory containing every copied package's actual name, version, license and
relative location, including installed Linux native variants and the locked
tsx/TypeScript qualification tools. Package license and NOTICE files remain
beside the packages. This inventory supplements the desktop license bundle;
it does not reinterpret the vendor terms governing Claude or Cursor.

The runtime also includes pinned Ubuntu resolute Git LFS 3.7.1 and Ubuntu noble's
Noto Color Emoji, Unifont, Cyrillic X fonts, scalable Bitstream fonts, IPA Gothic,
WenQuanYi Zen Hei, Loma and GNU FreeFont packages. Their exact versions, archive
and copyright hashes, licenses and signed archive provenance are recorded in
[`third_party/runtime-assets/lock.json`](third_party/runtime-assets/lock.json).
The generated license bundle includes their notices and Git LFS's linked Go
dependency notices (MIT/BSD/Apache/MPL terms). Unmodified font packages retain
their OFL, IPA, Bitstream, M+ and applicable GPL/font-exception notices. Required
GPL font and MPL go-uuid source archives/build recipes accompany the runtime.
See the [provenance and update guide](third_party/runtime-assets/README.md).

## Maintenance policy

Any change that adds, removes, upgrades, vendors, generates, or packages a
third-party component must update the lockfile and regenerate the bundle in the
same change. A new `Unknown`, `SEE LICENSE IN …`, or missing standalone license
must be reviewed explicitly; do not infer that an npm package is MIT merely
because this repository is.

The generated native inventory currently targets the only release architecture,
macOS arm64. Adding macOS x64, Windows, or Linux desktop packaging must update
`PACKAGED_PLATFORM_PACKAGES` in `scripts/generate-third-party-licenses.mjs` and
add target-specific packaging assertions in the same change.

This file is an engineering inventory, not legal advice. The project owner is
responsible for confirming trademark, service terms, privacy obligations,
export controls, and binary redistribution rights before each public release.

### Control-plane Codex authentication keeper

The control plane installs the exact `@openai/codex` Local pin native runtime for
authentication-only managed-cache renewal. It is Apache-2.0 licensed by OpenAI;
its platform artifact and bundled notices remain in the installed package.
This is separate from the desktop protocol/type-generation and packaging paths
documented above.

## OpenCode provider directory

Zeros derives provider display names and API key environment names from the models.dev snapshot shipped in OpenCode 2.4.4. Regenerate it with `node scripts/generate-opencode-providers.mjs`. The MIT license texts are under [third_party/opencode](third_party/opencode/). The OpenCode executable is downloaded separately on demand.
