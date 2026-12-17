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
The legacy `design: false` relay contract stays unchanged. The desktop offers
a read-only tab on a running, writable creator workspace. Team execution,
Remote, browser automation, canvas edits and agent selection attachment are
outside this preview. Local keeps its native canvas.

Select a repository, directory, page and HTML frame. Discovery includes tracked
and non-ignored files under Git, using v3 registrations and v2 canvases. The
worker prepares linked CSS, local assets, registered components and declared
CSS or Tailwind sheets. Repository build commands, Sass builds and remote
resources are omitted. Fonts depend on the image and available local assets.
The viewer supports fit, actual size and explicit refresh. Workspace changes
on the existing refresh bus revalidate the active preview. There is no timer
polling the filesystem.

Only one capture runs per worker. Chromium starts on demand with a new offline,
script-disabled context per frame and closes after 30 idle seconds. The desktop
receives scene metadata and a bounded PNG for the selected frame. Revalidation
can return the same revision without the PNG. Frames above 16,777,216 layout
pixels, unknown or excessive surface costs, and catalogs or captures that
exceed the wire budget fail closed. The preview image is limited to 2,048
pixels per edge and 1,900,000 base64 characters. The main process keeps the
grant and port cookie private.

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

The Cloud worker and desktop each retain up to eight recently used pictures
within an 8 MiB encoded budget. The desktop scopes the cache to the mounted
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
