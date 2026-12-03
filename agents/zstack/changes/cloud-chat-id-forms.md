# Cloud history reads are keyed by the scoped chat ID

A new history-notice path in `WorkspaceRuntimeClient` (the account stream)
passed the stream's workspace-local chat ID to `invalidateHistory`. Nothing
failed: the invalidation matched no cached window and the revision hint was
never found, so the notice silently did nothing. The outbox test passed
because it mocked the bridge.

Cause: the renderer keys cloud history reads, `staleChatRevisions` and
`knownHistory` by `cloudScopedId(target, chatId)`. Worker `DB_CHANGED` notices
scope their IDs before invalidating. Server frames (relay, account stream,
receipts) name the bare workspace-local ID.

Rule: convert at the edge that receives a server frame, with
`cloudScopedId(target, id)`, before any cache lookup. Test each new
invalidation path through the real `WorkspaceRuntimeClient`, by asserting the
next `messages.window` read, not only through a mocked bridge.

Target: `gotchas.md` (cloud history cache).
