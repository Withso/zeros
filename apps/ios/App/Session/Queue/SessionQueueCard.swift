import SwiftUI
import ZerosCore

/// Your messages that wait to be sent.
struct SessionQueueCard: SessionDockCard {
    let desk: SessionDesk
    let onFold: (() -> Void)?
    @Environment(\.sessionCardForm) private var form

    init(model: SessionModel) { self.init(desk: model.desk) }

    init(desk: SessionDesk, onFold: (() -> Void)? = nil) {
        self.desk = desk
        self.onFold = onFold
    }

    static func isShown(_ model: SessionModel) -> Bool { model.desk.shown.contains(.queue) }

    static func blocks(_ desk: SessionDesk) -> Bool {
        guard let face = desk.queue else { return false }
        return SessionQueueWords.blocks(face, isFull: desk.sender.queue.isFull)
    }

    var body: some View {
        if let face = desk.queue {
            SessionQueueBody(face: face, messages: desk.messages, why: desk.why, busy: desk.queueBusy,
                             isFull: desk.sender.queue.isFull, small: form == .small, oneLine: form == .line,
                             agents: agents(face), onFold: onFold) {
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

    private func agents(_ face: SendQueueFace) -> SessionModelChoice? {
        guard case .chooseAgent(let id)? = face.action, let action = face.action else { return nil }
        return desk.replacement(for: id) ?? SessionModelChoice(desk) { desk.act(action) }
    }
}
