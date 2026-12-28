import Foundation
import ZerosCore

/// The newest rows of a chat as its running workspace has them, over the ones of the server's history: an answer appears as
/// it is written, and not some seconds later.
nonisolated struct SessionNewestRows: Equatable, Sendable {
    var window: TranscriptLiveWindow?
    /// The workspace tells of each change. Without that the history overtakes these rows.
    var isHeard = false

    /// Keep the last words through disconnects while accepting saved corrections and later turns.
    func over(_ history: TranscriptSnapshot) -> TranscriptSnapshot {
        guard let window else { return history }
        return history.showing(window, isHeard: isHeard)
    }
}

extension SessionChat {
    /// Keeps the newest rows as the workspace has them, while there is something to hear and until the caller lets go of it.
    func followRows(_ model: SessionModel) async {
        guard case .listen = model.taskWatch else { return newest.isHeard = false }
        let bridge = model.bridge
        await followRows(await bridge.news(), chatID: model.key.chatID, calls: bridge) { [weak model] in
            model?.store.transcript.value?.read.snapshot
        }
    }

    func followRows(_ news: AsyncStream<WorkspaceNews>, chatID: String, calls: any SessionTaskCalls,
                    history: @escaping () -> TranscriptSnapshot? = { nil }) async {
        // What changes while a read is on its way is read with the next one.
        let (wishes, wish) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        let reading = Task { [weak self] in
            for await _ in wishes { await self?.readRows(chatID, calls: calls, history: history) }
        }
        defer {
            wish.finish()
            reading.cancel()
            newest.isHeard = false
        }
        for await item in news {
            switch item {
            case .connected: wish.yield()
            case .changed(let kinds, let chats): if kinds.contains("messages"), chats?.contains(chatID) != false { wish.yield() }
            case .disconnected: newest.isHeard = false
            case .session: continue
            }
        }
    }

    /// Reads what changed since the last read, and all of the newest rows at first or when the two don't fit together.
    private func readRows(_ chatID: String, calls: any SessionTaskCalls, history: () -> TranscriptSnapshot?) async {
        do {
            var next: TranscriptLiveWindow?
            if let window = newest.window {
                let result = try await calls.send(.operation("messages.changes", window.changes(chatID)), timeout: .seconds(15))
                next = window.taking(result, history: history())
            }
            if next == nil {
                let result = try await calls.send(.operation("messages.window", TranscriptLiveWindow.request(chatID)), timeout: .seconds(20))
                next = TranscriptLiveWindow(result, after: newest.window, history: history())
            }
            guard !Task.isCancelled, let next else { return }
            let rows = SessionNewestRows(window: next.anchored(to: history()), isHeard: true)
            if newest != rows { newest = rows }
        } catch {
            // The connection broke, or this workspace doesn't tell: the history goes on by itself.
        }
    }
}
