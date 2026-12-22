# H1 · Open this Mac’s personal projects remotely

Revised proposal for Arun · Design only · History agreed with 410 and the reviewer

**First proof after approval.** Pair two installed Dev apps through Relay. Open an existing personal chat on Mac A from Mac B, send once and see the same message and reply on both. Verify the signed, single-file Bun engine owns A’s profile and no Node host opened it. Kill the Relay process and confirm Local still works. Stop here on failure, before building the wider feature.

**One owner.** Inside that engine, reuse B’s host admission, directory, grants, queue and receipts with a private host ledger. Keep the existing profile lock and Local resolver. No schema change to `zeros.db`. Run all H1 network I/O in a supervised Relay process, following `relay-host.ts`. Use private, bounded IPC. The engine verifies devices, signed directory updates and every operation. The Relay process has no database or desktop bearer. A separate host keeps independent storage, keys and service.

**Scope for approval.** Only the owner’s paired devices and personal projects. Choose “All my projects, now and later” or “Chosen projects” (initially empty). Recheck ownership, selection, device grants and workspace binding at dispatch and delivery. Hidden ids look absent. Revoke streams and cached views on removal. Read chats, files and changes. Start a chat, send, stop and answer an approval. Refuse direct editing, Git changes and terminals with a reason. Use a separate host to share with others.

**Existing and live history.** For every chat on an app host, the window uses only stored rows for content. `chats.history` subscribes that connection to that chat, then reads a page by message id with the turn opening. Flush pending output and read rows plus an opaque cursor together. Keep a bounded list of changed ids per open chat in memory, with no schema or index change. Notify at most once per second as a row grows. `chats.historyChanges` returns changed rows by id or resets after restart, overflow or unknown cursor. Bound pages by bytes and rows, advance only through rows returned, reject unknown page ids and recheck access for every notice and read. Allow only safe display fields including todos and answered questions. Preserve an omitted row for unsupported content. Never send paths, raw tool data or global revisions. Standalone hosts keep their existing event fold. Measure Relay bytes for a 32 KB answer.

**One running turn.** Mac follow-ups stay in the window with attachments, mentions and actions. Remote text waits in B’s queue. On completion the engine gives the attached window first claim on the next turn. It sends or passes. Detach or two seconds of silence releases the claim. A busy result leaves the losing message queued. Call the Local CLI’s `startTurn` with the remote operation id as Local turn and message id. Record the mapping in the ledger. Recover by id, never by resending uncertain work. Stop on either device pauses remote dispatch. Check the exact active turn immediately before `cancelTurn`. Both answer the same pending request, once, by its original deadline.

**Lifecycle.** Opt-in alone registers login start. Respect System Settings removal. Keep in Background detaches the window. Quit Completely drains and exits. Remember the choice. Logout stops access. At login require the original profile and unlocked Keychain. Reuse AC-only sleep prevention. After wake recheck access and pauses. Update only when idle, preflight both databases and refuse incompatible rollback. Off adds no listener, login item, process or host startup work. Measure against A.

**Allow remote access to this Mac?**

Your other computers can read the projects you choose, send messages to agents here and approve what they ask to do. Approving a command runs it on this Mac. Zeros starts at login and keeps this Mac awake while it’s plugged in.

**Allow** · **Cancel**
