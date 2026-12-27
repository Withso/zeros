import Foundation
import ZerosCore

/// The newest rows of a chat as its running workspace has them, over the ones of the server's history: an answer appears as
/// it is written, and not some seconds later.
nonisolated struct SessionNewestRows: Equatable, Sendable {
    var window: TranscriptLiveWindow?
    /// The workspace tells of each change. Without that the history overtakes these rows.
    var isHeard = false

    /// What the chat shows. Words that stand already never go back to fewer: once nothing is heard any more, the rows stay
    /// until the history has as much.
    func over(_ history: TranscriptSnapshot) -> TranscriptSnapshot {
        guard let window, isHeard || !history.covers(window) else { return history }
        return history.showing(window)
    }
}

extension SessionChat {
    /// Keeps the newest rows as the workspace has them, while there is something to hear and until the caller lets go of it.
    func followRows(_ model: SessionModel) async {
        guard case .listen = model.taskWatch else { return newest = SessionNewestRows() }
        let bridge = model.bridge
        await followRows(await bridge.news(), chatID: model.key.chatID, calls: bridge)
    }

    /// `patience`: how long the rows stay for the history once nothing is heard of them any more.
    func followRows(_ news: AsyncStream<WorkspaceNews>, chatID: String, calls: any SessionTaskCalls,
                    patience: Duration = .seconds(20)) async {
        // What changes while a read is on its way is read with the next one.
        let (wishes, wish) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        let reading = Task { [weak self] in
            for await _ in wishes { await self?.readRows(chatID, calls: calls) }
        }
        defer {
            wish.finish()
            reading.cancel()
            letRowsGo(after: patience)
        }
        for await item in news {
            switch item {
            case .connected: wish.yield()
            case .changed(let kinds, let chats): if kinds.contains("messages"), chats?.contains(chatID) != false { wish.yield() }
            case .disconnected: letRowsGo(after: patience)
            case .session: continue
            }
        }
    }

    /// Reads what changed since the last read, and all of the newest rows at first or when the two don't fit together.
    private func readRows(_ chatID: String, calls: any SessionTaskCalls) async {
        do {
            var next: TranscriptLiveWindow?
            if let window = newest.window {
                next = window.taking(try await calls.send(.operation("messages.changes", window.changes(chatID)), timeout: .seconds(15)))
            }
            if next == nil {
                next = TranscriptLiveWindow(try await calls.send(.operation("messages.window", TranscriptLiveWindow.request(chatID)),
                                                                 timeout: .seconds(20)))
            }
            guard !Task.isCancelled else { return }
            let rows = SessionNewestRows(window: next, isHeard: next != nil)
            if newest != rows { newest = rows }
        } catch {
            // The connection broke, or this workspace doesn't tell: the history goes on by itself.
        }
    }

    private func letRowsGo(after patience: Duration) {
        guard newest.isHeard else { return }
        newest.isHeard = false
        let left = newest
        Task { [weak self] in
            try? await Task.sleep(for: patience)
            // Unless they were heard of again meanwhile.
            if let self, newest == left { newest = SessionNewestRows() }
        }
    }
}
