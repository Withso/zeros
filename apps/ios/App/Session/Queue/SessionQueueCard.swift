import SwiftUI
import ZerosCore

/// The messages of this chat that wait.
struct SessionQueueCard: View {
    let desk: SessionDesk
    /// A card that needs you stands above it.
    var oneLine = false

    var body: some View {
        if let face = desk.queue {
            SessionQueueBody(face: face, messages: desk.messages, why: desk.why, busy: desk.queueBusy,
                             isFull: desk.sender.queue.isFull, small: desk.isWriting, oneLine: oneLine) {
                desk.act($0)
            } row: { row in
                if case .copy(let id) = row {
                    if let message = desk.messages.first(where: { $0.id == id }) { SessionClipboard.copy(message.text) }
                } else {
                    desk.act(row)
                }
            }
        }
    }
}

/// Stop, beside Send while the agent works.
struct SessionStopButton: View {
    let desk: SessionDesk

    var body: some View {
        if desk.showsStop { SessionStopDisc(state: desk.sender.stop) { desk.stop() } }
    }
}
