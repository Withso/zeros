import ZerosCore

nonisolated struct TranscriptReader: Sendable {
    let transport: any ShellTransport
    let cache: any ChatCache

    func read(_ base: ChatCacheRead, count: Int?, older: Bool) async throws -> ChatCacheRead {
        var current = try await page(base, count: count, older: older)
        // Older servers omit the opening when the page starts with a message sent into a running turn.
        // Follow the same earlier ranges as a retry, only while the named opening is missing and we make progress.
        guard case .range(_, _, let first) = current.nextRangeRequest, let row = current.snapshot?.rows[first],
              row.kind == "text", row.payload.contains("steeredTurnId") else { return current }
        let steer = SessionRow(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
        guard steer.isYours, let id = steer.fields["steeredTurnId"]?.text else { return current }
        while let snapshot = current.snapshot, current.nextRangeRequest != nil,
              !snapshot.turnOpenings.values.contains(where: { $0.msgId == id }),
              !snapshot.rows.values.contains(where: { $0.msgId == id }) {
            let next: ChatCacheRead
            do {
                next = try await page(current, count: snapshot.messageCount, older: true)
            } catch where showsSavedCopy(error) {
                try Task.checkCancellation()
                return current
            }
            guard let loaded = next.snapshot, loaded.rows.count > snapshot.rows.count else { return next }
            current = next
        }
        return current
    }

    private func page(_ base: ChatCacheRead, count: Int?, older: Bool) async throws -> ChatCacheRead {
        let key = base.key
        @Sendable func range(_ request: CloudHistoryRequest) async throws -> TranscriptRange {
            let reply = try await transport.range(key, request: request)
            try Task.checkCancellation()
            let page = try reply.checked(for: key)
            guard case let .range(chat, from, to) = request, chat == key.chatID,
                  page.fromIndex == min(from, page.messageCount), page.toIndex == min(to, page.messageCount)
            else { throw ShellError.mismatchedOwner }
            return page
        }
        @Sendable func since(_ revision: Int) async throws -> CloudMessageDeltaResult {
            let reply = try await transport.since(key, revision: revision)
            try Task.checkCancellation()
            return try reply.checked(for: key)
        }

        try Task.checkCancellation()
        var effect: TranscriptEffect
        if let held = base.snapshot {
            if older {
                guard let request = base.nextRangeRequest else { return base }
                effect = try await cache.merge(range(request), into: base, since: since)
            } else {
                effect = try await cache.apply(since(held.revision), to: base)
            }
        } else if count == nil {
            // Legacy lists omit counters; the mirror still knows the count at revision zero.
            switch try await since(0) {
            case let .resync(revision, size), let .changes(_, revision, size, _, _):
                effect = .readTail(atLeast: revision, messageCount: size)
            }
        } else {
            effect = .readTail(atLeast: 0, messageCount: count)
        }
        if case let .readTail(floor, newCount) = effect {
            guard let size = newCount ?? count, size >= 0, floor >= 0 else { throw ShellError.invalidHistory }
            effect = try await cache.loadTail(messageCount: size, replacing: base, atLeast: floor, fetch: range)
        }
        switch effect {
        case .committed, .ignored:
            var current = try await cache.read(key)
            guard current.generation == base.generation else { throw CancellationError() }
            // A saved list can predate the tail. Even a range for zero rows returns today's count
            // and revision, so a delta alone can't fill that gap on this launch or the next.
            if !older, let held = current.snapshot, held.messageCount > 0, held.rows[held.messageCount - 1] == nil {
                let filled = try await cache.loadTail(messageCount: held.messageCount, replacing: current,
                                                      atLeast: held.revision, fetch: range)
                guard filled == .committed else { throw ShellError.historyChanged }
                current = try await cache.read(key)
                guard current.generation == base.generation else { throw CancellationError() }
                guard let tail = current.snapshot, tail.messageCount == 0 || tail.rows[tail.messageCount - 1] != nil
                else { throw ShellError.historyChanged }
            }
            return current
        case .invalidated: throw CancellationError()
        case .readTail, .readSince: throw ShellError.historyChanged
        }
    }
}

private extension CloudHistoryReply {
    nonisolated func checked(for key: ChatCacheKey) throws -> Result {
        if let workspace, workspace.id != key.workspace.workspaceID || workspace.organizationId != key.workspace.organizationID {
            throw ShellError.mismatchedOwner
        }
        return result
    }
}
