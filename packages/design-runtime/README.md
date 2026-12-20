# Design runtime

The desktop engine and cloud worker share the Design directory format. The desktop
adapters supply file access, dependency tracking, imported styles and the last
valid component render. Each frame preparer owns its stylesheet cache. Tests can
prepare a captured set of sources and assets with `createSnapshotRuntime`.
Thumbnail sheet layout and composition are portable. The renderer that captures
pixels still belongs to the host.

## Cloud preview rollout

Set `CLOUD_V2_DIRECT_DESIGN_ENABLED=true` on both the API and lifecycle
processes. The default is off. Publish a worker with the preview protocol
and build a fresh Cloud Computer image with that pin. The builder installs the
pinned Playwright Chromium headless shell with Linux dependencies before
repository scripts and checks a sandboxed launch as the VM user. Shared base
images are keyed by runtime, so enable the flag before building the new pin.
A failed browser install leaves other workspace features available. Existing
images need a rebuild or a sandbox-capable system Chrome or Chromium. Opening
the tab, creating a workspace and waking a VM never install a browser.

The existing workspace catalog advertises `designPreview: 1` to the creator.
The legacy `design: false` relay contract stays unchanged. A running, writable
creator workspace can also offer layer editing through the direct socket.
Older preview workers keep read-only viewing. Team execution, Remote,
and general browser automation remain unavailable.
Local keeps its native editing backend.

Select a repository, directory, page and HTML frame. Discovery includes tracked
and non-ignored files under Git, using v3 registrations and v2 canvases. The
worker prepares linked CSS, local assets, registered components and declared
CSS or Tailwind sheets. Repository build commands, Sass builds and remote
resources are omitted. Fonts depend on the image and available local assets.
A worker advertising `direct-design-canvas-v1` on the Design socket can
return frame positions and stacking order on request. Older clients receive
the original catalog. Older preview workers keep the single-frame viewer.
Workspace changes on the existing refresh bus and explicit refresh revalidate
the active preview. There is no timer polling the filesystem.

The canvas uses the desktop spatial index, camera math, zoom menu
and preview sizes. Scroll to pan, pinch to zoom, drag with Space or H, and
use V to select. Shift-click or drag a marquee to select up to 32 frames.
Double-click or use Shift+2 to fit a selection, Shift+1 for the page and
Shift+0 for actual size. The searchable frame picker jumps to any frame.
Selection is transient. Sending a message can attach the visible selection
on workers with interaction support.

The desktop composites cached pictures while the camera moves. If a dense
page fits entirely on screen, panning can slide the painted overview without
another backing store. Clipped frames and zoom changes require a redraw.
When movement settles, the selected frames and those closest to the center
take priority. The first 16 can use detail captures. The desktop negotiates
`direct-design-sheet-v1` on the existing Design socket to progressively
fill the rest of the visible page with small pictures. An older canvas
worker still serves only the priority set. Until pictures arrive, hover
over outlines to read frame names.

The single opening placeholder has a six-second presentation limit shared
by the catalog and the first image. A usable picture or camera input
reveals the canvas earlier. A late catalog keeps a loading status and
a late image leaves the actual frame outlines interactive. Neither case
cancels the request or marks it complete.

On a cold sheet-capable viewport with one to nine frames, the desktop
can request one 128-pixel preview per visible frame together before
sharpening just the frames that need more pixels. It skips the extra
pass when the view already has cached covers. Larger overview groups
keep their normal scheduling. A refresh restores exact-size cached
miniatures when the last view kept a sharper picture, so the worker
can verify the miniature instead of opening Chromium for it again.

Both hosts use the sheet layout and sandboxed frame documents from
`capture-sheet.ts`. The VM accepts at most six frames at the 384-pixel
tier or 24 at the 32, 64 and 128-pixel tiers. It may return a smaller
prefix to stay within resource limits. On dense pages the desktop groups
visible frames by tier and ID before checking which pictures it already has.
Selection and distance determine which group goes first. A camera change
cancels pending work. A connection failure stops the sweep until user action.

The first request runs alone. For small pictures up to 64 pixels, the
desktop can then send one more group while the worker captures the previous
group. If one sheet takes half the request deadline, or an overlapping
request takes 70% of it, the desktop returns to serial requests until
refresh. When worker RSS reaches 768 MiB or available memory falls below
1 GiB, new requests wait for the preceding capture before preparing a sheet. The worker drops source
buffers before handing the sheet to Chromium. Chromium captures one sheet
at a time and can start while the worker prepares the rest of a cold sheet.

The desktop caps the drawing surface at four million pixels. Decoded
pictures share a 48 MiB budget for up to 1,000 entries with sheet support
or 128 on older workers. A zoomed picture can be resized locally to leave
room for the overview. These limits exclude the browser process and
temporary decode buffers. Hiding the tab cancels outstanding work and
releases the drawing surface and decoded pictures. The mounted page retains
the camera and up to 64 compressed sheets within a 4 MiB budget. A single
versioned IndexedDB slot per desktop profile saves the latest overview at
32 or 64 pixels after the queue drains. The slot key includes the authorized
owner, workspace and VM generation, repository, directory, page and canvas
revision. Storage failure leaves the in-memory path available. Each crop
carries its own revision, so a change to one cell can retain its neighbours
even when the visible set changes. The desktop can paint these pictures
while verifying them through the direct VM connection. No hidden tab
schedules captures, decodes or polling.

Only one capture runs per worker. The first explicit sheet-capable catalog
with frames may start Chromium during the catalog round trip if memory
allows. Catalog refreshes never restart it. Chromium uses a new offline,
script-disabled context per sheet or individual frame and closes after 30 idle seconds. The desktop
receives scene metadata and bounded PNGs for requested frames. Revalidation
can return the same revision without the PNG. Frames above 16,777,216 layout
pixels, unknown or excessive surface costs, and catalogs or captures that
exceed the wire budget fail closed. The preview image is limited to 2,048
pixels per edge and 1,900,000 base64 characters. The main process keeps the
grant and port cookie private.

## Checkout updates and viewing controls

The visible Cloud tab subscribes to existing workspace file and agent-turn
notifications. Each notification invalidates the preview. During a read the
client keeps only the newest pending refresh, then checks the catalog again
through the direct socket. A source or dependency edit may leave the canvas
hash unchanged, so the visible pictures still require verification. A new
layout in the same page keeps the camera and surviving frame IDs, with a
fresh image cache. Changing owner, boot, repository, directory or page
retires that view. Manual refresh remains available if a notification is
missed. There is no separate Design polling loop.

## Desktop integration

The retained deck mounts `DesignWorkbenchSurface` for every supported target.
`designWorkspaceClient` resolves the editor or a preview host before any
editor hooks run. Personal and organization-owned Local checkouts keep the
existing engine bridge, editing state and renderer. A Cloud target requires
the exact current preview key. Switching owner or boot retires its host.
A repository change replaces the reader, while a metadata-only update with
the same identity preserves it. Remote remains disabled.

Both paths compose `DesignCanvasSurface`. Extend that surface, the shared
directory and page pickers, `DesignCanvasTools`, inspector tabs and
`design-canvas-navigation` for interactions available in both placements.
Pass host actions through the relevant capability. The shared navigation
code handles wheel ownership, pan and zoom math, tool shortcuts and fitting
the unobstructed viewport. Local retains its native camera paints, layers,
transactions and editing overlays. The preview renderer composites pictures
on the desktop and needs no local document or editor session.

The Boat adapter implements `DesignPreviewClient` for a single repository.
Its picture readers keep wire and grant details out of the canvas. The
preview shows frame geometry and a searchable, virtualized list of
top-level frames. A worker without placements can still return a single
frame image. Writable controls and nested layers require additional host
capabilities and cannot be inferred from preview access.

## Editing an active frame

Select one placed HTML frame and choose **Edit frame**. The desktop fits it
beside the inspector and requests its authored layers on demand. Search or
expand the tree, then choose a layer. The Design tab shows its editable
leaf text and supported inline declarations. Empty fields indicate a missing
inline override. They do not represent computed styles. The frame picture
updates after **Save changes** or Command/Control+S in the inspector.
**Discard** clears the current patch. **Finish editing** returns to the prior
camera. Changes are confined to the registered frame in the VM checkout.

The dedicated connection advertises `direct-design-layers-v1`. A compatible
desktop asks for `layers` on the catalog request. Without this negotiation
there is no layer UI. The desktop batches a layer's changes into one
`design.layers.apply` call. The worker uses the shared HTML identity and
text mutation helpers and the inline CSS adapter. A layer read returns a
bounded tree with the source revision, never the raw document. The editor
accepts up to 2,048 authored nodes, depth 64 and 16,384 UTF-16 code units
per editable text field. It does not expand generated component internals
or replace text across markup. It offers inline color, background color,
font size and weight, width, height, padding, border radius and opacity.

The source and layer operations share a write queue. A save checks the
registration, canvas hash, exact path and source revision and validates the
projected result before publishing. A conflict keeps the pending values
available for review. An interrupted write may already have reached disk.
Use **Reload frame** to discard the draft and check the VM before trying
again. Drafts stay in memory on this surface and are not saved across
workspace or checkout changes.

## Direct transport

`POST /v1/cloud-v2/workspaces/:id/design/grant` checks the creator,
membership, session, device and running boot. Each grant or renewal uses
the existing authorization path. Preview operations use the socket exclusively.
Electron connects through Boat's protected route to `/v2/worker/design` with
subprotocol `zeros.worker.design.v1`. The boot must advertise
`direct-design-v1` and preview operations additionally require
`direct-design-preview-v1`. Each renewal requires the same user and device.
The existing direct grant lifetime setting applies. No request opens a sleeping
VM or retries over the workspace relay.

Source operations are separate from the viewer. The client must supply the repository, directory, directory ID and frame ID.
The worker resolves the HTML source using a v3 registration and a v2 canvas.
Reads return the source and an opaque revision. Writes require that revision
and recheck the registration and file contents. The limit is 262,144 UTF-16
code units per frame and four concurrent requests per socket. A write changes
the VM checkout only. It never stages or commits.

Cancel outstanding requests on navigation and teardown. Cancellation stops
delivery and prevents a pending write from starting publication. Once the
atomic rename begins, a dropped reply leaves the outcome unknown. Read the
source again before retrying.

### Repeated visits

The Cloud worker shares an 8 MiB budget across up to 64 complete sheets
and individual pictures. Each sheet key includes the exact set of frames
and the size tier. The worker also retains up to 1,024 small-frame revision
records with at most 2 KiB of dependency metadata per record. When a sheet
changes shape or has one edited cell, the worker verifies each known
revision against its own inputs before skipping preparation. The single-frame desktop viewer retains up to eight
pictures within 8 MiB. The desktop scopes the cache to the mounted
owner, boot and repository, and releases the extra entries when hidden.
A revisit still requires a direct VM response. The worker rechecks the
registration and canvas revision, then verifies every recorded input through
the confined file reader, including absent components and repository styles.
A match can return the previously verified image or just its revision. A miss
prepares the current source before deciding whether Chromium must render it.
The cache retains hashes and paths, never file descriptors or source buffers.
It has no timer and adds no control-plane calls.

Large frame pickers search the full catalog but mount only a small window of
rows. Filtering and keyboard navigation are local. These optimizations leave
Local's existing frame residency, tile caches and editing pipeline in place.

### Measured layer editing

With `direct-design-layout-v1`, the desktop requests measurements only for
the frame in Edit mode. The worker prepares the same registered HTML, styles
and components used for preview. Its offline Chromium context measures boxes
and nine computed properties. Authored JavaScript remains disabled. The
desktop picks a visible box in the active frame and draws a selection outline
at the current camera scale. Rectangles approximate overlapping, clipped or
transformed shapes. Layers without boxes remain available in the layer list.

Dragging a supported box previews its offset locally. Save writes the CSS
translate value together with the other pending changes. The Component group
edits declared scalar attributes of the selected instance. An empty override
resets it to the inherited value. Slot structure, easing curves, generated
children and changes to a component definition through an instance are excluded.

Each change returns an opaque reference to an exact inverse in the VM.
The older editor keeps up to 24 steps per frame. The current worker retains
at most 100 layer inverses and 4 MiB of source string data.
Expired or conflicting inverses require a reload. History is never written
to the project, control plane or database. A worker without measurements
continues to support the operations it advertises.

### Sharing canvas controls

The existing inspector, Code editor, resize handles and inline spacing tools
consume the same selection and style actions on Local and measured VM layers.
Local keeps its resident document, gesture previews and save queue. On a
`direct-design-tools-v1` worker, opening an active frame supplies a bounded
table of computed styles. Equal styles share an entry. Navigation, hover and
pointer samples do not request more measurements. Older workers and layers
outside the table retain the previous property fields.

VM inspector changes are staged for Save changes. A paste or a drop into
another container in the same HTML file is a single revision-checked edit.
Clipboard data contains only an opaque token. The source stays in its checkout.
Replacing the page or workspace retires its clipboard. Moving a layer
between files requires the page editing capability below.

Unmerged index entries pause the affected repository on catalog refresh.
A checked write also examines the index before publication. The actor resolves
conflicts in the checkout and retries. Local retains its Git operation controls.

With `direct-design-tools-v2`, a layer can reference both a base style
record and a set of changed properties. Both indices belong to the exact
frame reply. The client merges them when needed, and only newly edited
styles are copied. The table budget stays fixed, and a v1 client continues
to receive full records.

### Nested editing and history

With `direct-design-tools-v3`, the active frame also supports Frame, Text
and Rectangle. These tools insert child layers into an existing registered
HTML frame. The client uses the same placement and editing controls as Local.
Drawing commits once on release. New text stays in the inline editor until
committed. Shift selects up to 32 layers. The inspector shows mixed values.
Arrow keys and drags stage changes until Save. Duplicate and Delete each
use a single checked write and history step.

Copy a layer or selection, switch frames on the same page, choose Edit frame,
select a destination and paste. The VM looks up both registered frame IDs in
the same repository and Design directory. It checks both source revisions
and the canvas revision, assigns new IDs and writes only the destination.
The destination cascade applies. Local stylesheet dependencies and asset
references follow the source. A link must resolve to a unique component registered in the directory.
The receiving frame must be an ordinary frame. A changed source requires a fresh copy.

On workers with only per-frame history, returning to a frame on that
page restores its undo and redo tokens if both
revisions still match. The desktop retains tokens for up to 16 frames within
the mounted page. The VM's shared inverse budget still applies. A retired
token cannot overwrite a changed file. Older workers keep their previous
editor and clipboard scope.

### Page editing

A worker advertising `direct-design-board-v1` accepts page edits and
explicit Live Page preview requests over the grant-bound Design socket.
The catalog includes notes, Live Page cards and component names only when
the desktop asks for page editing. Older workers keep their existing tools.
The desktop shares the drawing toolbar, presets, inline text editor,
note controls and Ask agent composer slot with Local. Only the visible
workspace can borrow its active writable chat's composer. Selection attachments require the interaction capability described below.

Draw on the page to create a frame or enter Edit frame to draw inside it.
New documents use the same frame and text templates as Local, including
relative stylesheet links. A preset also brings the new frame into view.
Cut leaves the source untouched until paste. A cross-frame move checks
both source revisions on the same page, publishes the destination first,
then removes the original. Insert component writes a registered instance
into the selected container. Moving a linked instance retains its options.

The worker serializes these edits with source and layer writes. It checks
the registration and file contents and attempts checked rollback on a
partial failure. Publication across files can be interrupted. After a
disconnect inspect the checkout before retrying. Do not replay a write
on a replacement connection.

### History

The native Edit menu, canvas shortcuts and toolbar act on the focused
Design surface. Text fields and the chat composer keep their own undo.
Page and layer changes share a chronological history across pages in one
mounted repository and Design directory. Undo follows the affected page.
The desktop keeps opaque tokens and selection metadata for up to 100 steps,
the same entry limit as Local. Small edits can use all 100. The VM keeps
the existing 4 MiB budget for each of the page and layer stores. A successful
restore exchanges its consumed token for one inverse. A new edit drops redo.
Large changes, a worker restart, switching owners or a conflicting external
edit can shorten the available history.

### Live Pages and selection attachments

Only a worker and desktop that negotiate `direct-design-interaction-v1`
exchange registered frame paths and interactive Live Page commands. A
board-only worker continues to provide manual static HTML previews. A
shared canvas file cannot open a server. The user must choose Preview in VM.

The worker fetches the initial HTML from the registered VM loopback server.
Only HTTP on an explicit unprivileged port other than the worker port is
accepted. The initial request has a four-second deadline and a 256 KiB
limit. URL credentials and redirects are rejected. A separate sandboxed,
offline Chromium context runs the application. The worker mediates requests
to that one origin. The original interaction mode permits GET only, freezes
between commands and keeps cookies, form submission and WebSockets disabled.

With `direct-design-app-v1`, the explicit preview action allows the app to
**change data on its server**. Only open a trusted app. Closing the preview
or undoing a canvas edit cannot reverse those changes. The app can use its
own temporary browser cookies, Authorization and CSRF headers, same-origin
forms, HTTP writes and up to four same-origin WebSockets. The desktop
profile, worker credentials and grant headers are never forwarded. External
identity providers, redirects, persistent login and WebSocket subprotocols
are unsupported. Use a test account. A session admits up to 256 subsequent
HTTP requests and shares a 12 MiB payload budget across them and the sockets.
Each request body or socket message is limited to 512 KiB.

Click, scroll, text entry and navigation keys rotate the input ticket.
An active app can send changed pictures for three seconds after input.
The worker then closes the sockets, stops the picture feed and suspends
scripts. The app must handle reconnects. Pick and capture pause immediately
after the operation. After 30 seconds without commands the context expires.
Reload starts a fresh session. Hiding the surface requests closure.

**Play** on a registered frame uses the same picture delivery mechanism
in a separate offline context with authored JavaScript disabled. A single
app or CSS playback can run on a worker at a time. The desktop requests
one next picture at a time on the existing direct connection. A wait ends
on a new image, cancellation, closure or six seconds without an update.
Playback also stops on Escape, selection change or teardown. The worker
drops duplicate pictures and spaces acknowledgements by 50 ms. These
are bounds on work, not a guaranteed frame rate. No file reads, database
transactions or new grants are required to deliver each picture.

Pick a part inspects an element without clicking it. Ask agent stages the
element details in the exact workspace's writable composer. Make frame
captures supported computed styles and markup, removes active content and
validates the fragment before saving it into the shared frame template.
Raster media, pseudo-elements and shadow DOM are outside the capture format.

Send freezes visible frame and layer references before asynchronous work.
The ordinary Cloud attachment pipeline stages a small selection file with
the repository, directory, page, paths, IDs and canvas revision. The agent
reads the working files in the VM. Selecting or dismissing a frame alone
does not send chat traffic. Prompt delivery and grant renewal still use
the existing service paths.

### Extended Cloud editing

The direct socket negotiates `direct-design-edit-v1` separately from the
original board and interaction capabilities. Older workers retain the
original picker and geometry readout. See [the canvas audit](CANVAS-PARITY.md)
for the remaining differences.

The worker accepts frame geometry and stacking changes for up to 32 members
of a single page. The desktop keeps pointer samples, snap guides, Option
distances and drag previews local. A release submits one revision-checked
edit. Duplicating creates new frame IDs and HTML files in that page's folder.
Removing a frame drops its registration and preserves the file. Undo restores
the registration. A component main cannot be removed or cloned using these
commands.

The shared page picker creates, renames and removes empty pages. Design
settings can create a top-level folder, rename one or unregister a folder.
Unregister moves the marker to `meta/design.unregistered.toml`. Restore
uses the same marker. Directory operations and manual style edits are
separate from the canvas undo stack. Style edits check the exact canvas
revision and the current contents of `tokens.css`. The Design system
dialog lists imported style paths and edits the manual stylesheet and
theme names. It does not run repository build commands.

Layer edits include names, sibling order, rotation, radii, instance
variants and slot assignment. The inspector can request a single offline
picture with a forced pseudo state. This read bypasses the normal thumbnail
cache. It returns up to 100 matching declarations and 128 computed variables.
Only the rendered layer carries that state. Frame checks cover missing
image alt text, duplicate layer IDs and horizontal overflow. PNG export
uses the preview resolution and the desktop save dialog.

For a trusted Live Page, **Keep live while selected** lets a changed-picture
feed continue beyond the normal active window. The worker suspends the
app if that reader disappears, and the desktop releases it on deselection
or hide. Pause, picking and capture stop live updates. The same-origin and
resource limits still apply.
