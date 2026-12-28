import SwiftUI
import ZerosCore

/// What the chat shows besides its page, read away from the screen: the lines about a Stop, and what you sent along with a
/// message that is on its way.
@MainActor @Observable
final class SessionTimelineExtras {
    /// By the message's id. Kept until the chat has its own pictures, so that they don't go and come again.
    private(set) var files: [String: [SessionAttachment]] = [:]
    /// By the id of the thing each line stands under.
    private(set) var stopped: [String: String] = [:]

    func readFiles(_ model: SessionModel, of ids: [String]) async {
        for (id, body) in SessionOutgoing.bodies(model.store.sender.queue, of: ids.filter { files[$0] == nil }) {
            let read = await SessionOutgoing.files(body)
            guard !Task.isCancelled else { return }
            files[id] = read
        }
    }

    /// When the lines are to be read again. Each word an agent writes is a change of the chat, and none of them is a stop.
    static func reason(_ model: SessionModel) -> SessionStopLines.Reason {
        let queue = model.store.sender.queue, page = model.chat.page, isLive = page?.live != nil
        return SessionStopLines.Reason(revision: isLive ? 0 : model.store.transcript.value?.read.snapshot?.revision ?? 0,
                                       items: isLive ? 0 : page?.items.count ?? 0, stops: model.store.sender.visibleStops,
                                       elsewhere: Set(queue.stopsElsewhere ?? []), taken: SessionOutgoing.taken(model).map(\.id))
    }

    func readStops(_ model: SessionModel) async {
        let reason = Self.reason(model)
        let items = (model.chat.page?.items ?? []) + SessionOutgoing.taken(model)
        let lines = await SessionStopLines.lines(items, model.store.transcript.value?.read.snapshot,
                                                 stops: reason.stops, elsewhere: reason.elsewhere)
        if !Task.isCancelled, lines != stopped { stopped = lines }
    }
}

/// Keeps `SessionTimelineExtras` up to date while the chat is on the screen.
struct SessionTimelineReads: ViewModifier {
    let model: SessionModel
    let extras: SessionTimelineExtras
    /// The messages on their way.
    let outgoing: [String]

    /// Read back as for a retry. Never page the chat back automatically while someone is reading further up.
    private var opening: String? {
        guard model.atEnd, model.canWrite, !model.isWorking, model.store.sender.pathOnline else { return nil }
        return model.page?.missingOpening
    }

    private func readOpening() async {
        guard let id = opening else { return }
        let store = model.store
        while !Task.isCancelled, opening == id, let read = model.page?.read,
              read.nextRangeRequest != nil, let count = read.snapshot?.rows.count {
            await store.open(older: true)
            guard let next = model.page?.read.snapshot, next.rows.count > count else { return }
        }
    }

    func body(content: Content) -> some View {
        content
            .task(id: opening) { await readOpening() }
            .task(id: outgoing) { await extras.readFiles(model, of: outgoing) }
            .task(id: SessionTimelineExtras.reason(model)) { await extras.readStops(model) }
            .onChange(of: model.changeFate, initial: true) { _, fate in model.changeTurned(fate) }
    }
}
