# Local and Cloud Design audit

## Engine mode (direct-design-engine-v1)

A VM whose Design socket advertises `direct-design-engine-v1` runs the
desktop's own Design engine (`apps/desktop/src/engine/design`, bundled with the
VM's `apps/cloud-worker/src/design-server/host` services). The Design tab then
mounts the Local editor, and every `design.*` request goes to that engine on
the direct Design socket. Behavior is shared except for these boundaries:

| Area | Cloud | Boundary |
| --- | --- | --- |
| Directory switch | Adapted | `design.directory.activate` writes the VM's private pointer in its data directory; Local writes its workspace-local settings. Same target validation and edit lane. |
| Directory registration, adoption, rename, removal | Missing | The VM refuses these lifecycle operations. First-use creation works. |
| Live pages | Adapted | The VM's browser renders them through `design.preview.live`; the Mac never loads the VM's localhost. Interaction and live app follow the VM's capture host. |
| Preview jobs, page thumbnails | Adapted | A VM with a browser draws them through the desktop's capture service, many frames to one screenshot, and keeps them in its private storage. Fonts that only the Mac has fall back. |
| Recordings | Missing | The VM has no recorder. |
| Agent edits on the canvas | Adapted | No pushed frame changes: the canvas re-reads on each Git refresh. |
| Agent verification | Missing | A cloud Send names the selected frames' source paths and IDs. It carries no source snapshot, validate or capture command, or HTTP preview, and no frame pill to jump back from. |
| Reply size | Limit | One reply is at most 16 MiB. A larger one fails alone with `DESIGN_TOO_LARGE`. |
| Several repositories | Adapted | A workspace of several opens the picture preview with its own repository choice, not the shared editor. Send and a component request name the Design folder from the project folder, where the agent runs. The shared editor's requests name it from the repository and need the same before it opens here. |

The rest of this document covers the older picture preview. The Design socket
still serves its operations, and the editor uses its live page capture.

## Picture preview

This review covers the current Local editor on macOS and the creator's writable
Boat checkout with all Design capabilities enabled. Local Personal and
organization workspaces use the same editor. An older worker may only offer
preview. No Remote client is enabled by this work.

**Shared** identifies an actual shared implementation. **Adapted** means the
Cloud path implements a related operation with a different interaction, data
source or limit. An adapted row can still have missing operations. The rightmost column names them.
These labels describe code coverage. A Local browser test does not certify a
Cloud gesture. For the source of truth, start in
`apps/desktop/src/renderer/features/design-workspace/`. The file stems below
omit `design-` and the extension.

## Navigation, selection and tools

| Local behavior | Cloud | Evidence and boundary |
| --- | --- | --- |
| Directory, page and frame pickers, search, reveal | Shared | `preview-workspace` and `picture-canvas` use the existing controls. The scene renders the selected page. |
| Register, migrate, rename or delete directories, manage pages | Adapted | The shared page picker creates and renames pages and removes empty ones. `scene-library` creates and renames top-level folders, unregisters them reversibly and restores their original IDs. Legacy migration, nested folder renames and destructive deletion remain outside the Cloud controls. |
| Toolbar and inspector visibility, tab shortcuts, focus return | Shared | `canvas-surface`, `inspector-tabs`, `picture-canvas`. Visibility follows the active owner. |
| Camera zoom menu, wheel, pinch, anchored zoom, pan | Shared | `canvas-navigation`, `canvas-camera`, `canvas-math`. Pointer samples and camera transforms stay on desktop. |
| Space, Hand, Select, +/- and actual size, fit page or selection | Shared | `scene-viewport` uses the shared camera shortcut resolver and actions. |
| Double-click, hover, cursor, pointer capture and cancellation | Adapted | `scene-viewport` fits on double-click, highlights small frames and cancels interrupted drags. Enter, Shift+Enter, Escape up one level, Command-hover hierarchy dots and double-click descent through visible containers are missing. |
| Click, Shift toggle, marquee, authored z order, selection outline | Adapted | `scene` and `scene-viewport` select up to 32 frame IDs. Marquee finds frames. Inside Edit frame use layer selection. |
| Move, nudge, resize, rename, clone, delete or reorder existing top-level frames | Adapted | The scene stages drag or resize locally and publishes one checked group change. Geometry fields, name, arrows, Shift nudge, copy, paste, duplicate and stacking act on registered frames. Removing a frame retains its source. Component mains cannot be removed or cloned from here. |
| Multi-frame drag, align, distribute, snap guides and distance overlays | Adapted | `scene-geometry` uses shared snap and resize math. Select multiple frames to align or distribute, or hold Option while hovering another frame to see gaps. Drag-to-nest between separate top-level files remains absent. |
| Frame, rectangle and text tools, F/R/T, presets, click and drag | Adapted | `picture-canvas`, `canvas-controls`, `canvas-editing`. New files on the page or nested markup inside Edit frame. |
| New text draft, fixed-width text, commit and Escape | Shared | `inline-text-editor` supplies the overlay. The VM receives the checked insertion on completion. |
| Edit existing text in place | Adapted | Existing editable text is changed in the layer field. Double-clicking the picture does not enter Local's content editor. |
| Notes, Shift+N, Live Page cards, select, move, resize and remove | Shared | `canvas-items` and `picture-canvas` use checked board put/remove actions. Application interaction has a separate VM adapter. |
| Canvas color and background controls | Shared | `canvas-background-editor` and the UI store save a view color for the Cloud owner, repository, folder and page. The color never changes the authored source. |
| Preview, export PNG, frame lint diagnostics | Adapted | The frame inspector opens a bounded picture preview and uses the native PNG save action. On-demand frame checks report missing alt text, duplicate IDs and horizontal overflow. Local has richer lint, export scales and layer crops. |

## Layers, gestures and inspector

| Local behavior | Cloud | Evidence and boundary |
| --- | --- | --- |
| Layers tree, filtering, collapse, focus, keyboard selection | Adapted | `layer-editor` and `frame-picker` operate on the selected document. The worker bounds the table at 2,048 layers, depth 64. |
| Name editing, row reordering, disclosure of generated descendants | Adapted | `layer-editor` stages data-name edits and moves a measured child up or down within its parent. Generated descendants are unavailable as editable rows, and Local's manual-change counter remains absent. |
| Hit testing, nested selection, outlines, Shift selection | Adapted | `scene-viewport`, `layer-layout`. Measured rectangles approximate transforms, occlusion, clipping and nonrectangular shapes. |
| Single and multi-layer drag, arrows and Shift nudge | Adapted | `layer-editor`, `scene-viewport`. Supported offsets stage translate values, with a local outline during motion. |
| Reparent on drop, reorder inside a parent, modifier bypass | Adapted | `canvas-editing` resolves measured destinations. Command or Control bypasses nesting. Direct drag across files is absent. |
| Resize handles, position and size, interrupted pointer | Adapted | `picture-selection` uses shared handles and layout math on one measured layer. A lost pointer cancels the change. |
| Inline padding, side or axis changes, gaps and Option interaction | Adapted | Shared `DesignSelectionMeasurements` and spacing actions. No guarantee of equivalent reflow or transformed handles during a drag. |
| Rotate handle, multi-layer resize, snapping, parent constraint feedback | Adapted | The VM uses shared rotation and radius handles, Shift rotation steps and Option single-corner edits. Group resize is limited to movable measured boxes. No general affine or pinned-parent preview on this path. |
| Copy, cut, paste, duplicate, Backspace and Delete | Adapted | `selection-shortcuts`, `clipboard`, `layer-editor`. Same checkout, mounted page and matching revisions. Cut waits for paste. Cross-frame transfer uses source IDs. Option-drag can duplicate a movable layer. The replica is committed on release. |
| Style, Code, Layers tabs, title and type | Shared | `inspector-tabs`, `scene-inspector`, `layer-editor`. Code requires measured details. Geometry fields require the editing capability. |
| Numeric scrub, typed values, mixed selection, reset and keyboard edits | Adapted | Shared `InspectorStyleField` and `style-editor` stage supported declarations. Save or Command/Control+S publishes. Discard clears the draft. |
| Size, min/max, position, direction, wrap, alignment, gap, padding, grid, child sizing and fit | Adapted | `style-editor` and auto-layout controls consume measured details and available parent data. Cloud refreshes layout after a save. |
| Appearance, blend, opacity, independent corners, fills and strokes | Adapted | Shared style sections and color fields. Inline overrides do not carry the entire Local cascade and token context. |
| Text, font, line height, letter spacing and alignment | Adapted | Shared typography editor on supported layers. Installed fonts and asset availability depend on the VM. |
| Effects, shadows, transforms, transitions, easing, advanced CSS | Adapted | Shared sections and computed CSS editor for the measured subset. Fallback workers expose a reduced set of fields. |
| Held hover, focus and pressed states, style origins, field marks, token links and detach | Adapted | `scene-inspection` requests one isolated render with normal, hover, pressed or focus state. It shows matching rules and inline declarations, computed variable values, color linking and detach. The list is bounded and does not reproduce every cascade winner or Local field mark. |
| Variables, themes, Design system browser and source editing | Adapted | Design settings opens `scene-library` to edit tokens.css and theme declarations. Registered style source paths are listed. Local's full visual variable browser, source setup and build commands remain separate. |
| Insert component, scalar options and reset | Adapted | `layer-editor` links a registered main into an ordinary frame. Inputs edit scalar overrides. Generated children are excluded. |
| Edit main, create component brief, instance states, rich option and slot editing | Adapted | A same-page main can be revealed from a measured instance. Draft component request stages a brief in a writable chat. Variant and slot pickers, declared boolean and choice options and validated easing values are supported. Editing generated slot content and the complete Local option UI remain separate. |

## Rendering, persistence and collaboration

| Local behavior | Cloud | Evidence and boundary |
| --- | --- | --- |
| CSS frame playback, Play, Stop and Escape | Adapted | Shared playback button, `scene-playback` and worker `design-chromium`. One sandboxed frame at a time. Panning out of view stops playback. The picture cannot receive native HTML control or hover interactions. Authored JavaScript stays off. |
| Live Page clicks, scroll, typing, navigation, Pick, Ask, Make frame | Adapted | `canvas-live-page` and worker `design-live`. An explicit VM preview enables interaction. Capture serializes the supported subset of computed styles and markup. |
| Authenticated app changes and real-time data | Adapted | Worker `design-live-network` and `design-live-feed`. Temporary same-origin login, writes and sockets. Three-second default active window with an explicit live mode. See [runtime limits](README.md#live-pages-and-selection-attachments). |
| Continuous background apps, external OAuth, browser profile and arbitrary web navigation | Adapted | Keep live while selected extends updates on a visible app. Pausing closes sockets. Sessions remain ephemeral and same-origin. Hidden execution, external OAuth, personal profiles and arbitrary navigation are excluded from the VM contract. |
| Draft, save, reload, external change and conflict recovery | Adapted | `board-editor`, `layer-editor` and worker `design` check revisions. Interrupted writes are not retried automatically. Local uses its native save queue. |
| Undo, redo, Edit menu, text focus, redo invalidation and cross-page history | Adapted | `board-editor` follows the owning page. Up to 100 entries with separate 4 MiB VM inverse budgets. Worker restart or a stale revision may shorten history. |
| Pause for unmerged source and resume | Shared | `DesignCheckoutPause` also guards the Cloud editor. Resolve in the checkout. Local managed Git operation controls stay Local. |
| Ask agent, attach visible selection, keep composer scoped to owner | Adapted | Existing composer slot and Cloud selection attachment on Send. A preview, pointer or selection change alone does not send a message. |
| Cold opening, thumbnail priority, warm return, zoom, hidden surface retirement | Adapted | `scene-pictures` and `scene-cache` use bounded VM sheets and decoded pictures. Local keeps document residency and GPU paths. Compare visible paint and full overview separately. |
| Hidden tabs, stale replies and previous owners | Adapted | `preview-workspace`, `scene-viewport`, `scene-playback` and the direct bridge guard owner changes. Old replies must never retarget a new document. |

## Verification map

Use the Local `scripts/ui-smoke-design-*.mjs` scenarios as the interaction
reference. The renderer suites `cloud-design-preview.test.ts`,
`design-cloud-canvas.test.ts` and `design-scene-cache.test.ts` cover the
Cloud adapters and transport races. Use the cloud worker's
`design-board.test.ts`, `design-layers.test.ts`, `design-session.test.ts`,
`design-preview.test.ts` and `design-live.test.ts` for persisted effects and
browser behavior. Chromium tests require `ZEROS_TEST_DESIGN_CHROMIUM`.
A passing test of an adapter cannot establish pixel or timing equivalence.

Before enabling this by default, verify the remaining workflow differences with
the same user actions and saved sources on both hosts. Preserve the
existing Local renderer and owner boundaries throughout.
