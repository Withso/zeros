import SwiftUI
import UIKit
import ZerosCore

/// Changing a message that the agent has already: the chat starts again from there, and what followed goes away.
struct SessionChange: Equatable {
    /// The files go back to how they were before the message.
    var putsFilesBack = true
    /// The message the workspace took away, until every row that is read has lost it.
    var cut: String?
    /// The same for as long as the chat is open: sending once more doesn't take it away again.
    var begun: String?
    /// The workspace gave no answer, so it may have taken it away.
    var unsure: String?
    /// The number the workspace gave to what it took away. It puts all of it back for as long as the chat hasn't gone on.
    var taken: String?
    /// The changed message, from when this iPhone has it until the workspace does.
    var sent: String?

    /// What became of the changed message.
    enum Fate: Equatable { case none, waits, refused, arrived }
}

extension SessionModel {
    var changesSent: Bool { if case .sent = editing?.message { true } else { false } }

    /// Puts a sent message back into the field, with the files that the workspace still has.
    func change(_ message: SessionMessage) {
        chat.change.putsFilesBack = true
        edit(.sent(id: message.id), text: message.text)
        composer.restore("", message.attachments.compactMap(PromptAttachment.init))
    }

    /// Sends the changed message in place of the one it was. What can fail beforehand is checked by whoever calls this,
    /// and when `send` still fails, the chat and the files come back. `send` returns the new message's id.
    func replace(_ id: String, by send: () async throws -> String) async throws {
        try await startAgain(from: id)
        do { chat.change.sent = try await send() } catch {
            await bringBack()
            throw error
        }
    }

    /// Takes the message and what followed it out of the chat, right before the changed one is sent.
    func startAgain(from id: String) async throws {
        guard chat.change.begun != id else { return }
        let filesToo = chat.change.putsFilesBack
        do {
            if isAsleep { guard try await workspaces.start(workspace) else { throw WorkspaceRequestFailure.asleep } }
            // The workspace would end the turn too, but then this iPhone took it for a Stop from somewhere else, and what is
            // sent next would wait for Resume.
            if store.sender.canStop {
                await store.sender.stopTurn()
                guard store.sender.stop == .idle else { throw WorkspaceRequestFailure.noAnswer(mayHaveRun: false) }
            }
            let answer = try await requests.request("turns.reset", [
                "chatId": .string(key.chatID), "turnId": .string(id), "mode": filesToo ? "filesAndTranscript" : "transcriptOnly",
            ], timeout: .seconds(120))
            chat.change.taken = answer.objectValue?["resetId"]?.text
            tellOfFilesLeft(answer)
        } catch WorkspaceRequestFailure.refused where chat.change.unsure == id {
            // It isn't there any more: the workspace had done it when its answer got lost.
        } catch {
            if case WorkspaceRequestFailure.noAnswer(mayHaveRun: true) = error { chat.change.unsure = id }
            composer.note = .words(String(localized: "Couldn’t change this message. Try again."))
            throw SendError.inProgress
        }
        chat.change.begun = id
        chat.change.cut = id
    }

    /// Puts back what the workspace took away for a changed message that didn't go.
    func bringBack() async {
        guard let taken = chat.change.taken else { return }
        do {
            let answer = try await requests.request("turns.undoReset", ["resetId": .string(taken)], timeout: .seconds(120))
            // Without a word that it is back, the chat went on, or an earlier try did it and its answer got lost. The next
            // change then takes either for right.
            let isBack = answer.objectValue?["transcriptRestored"] == .bool(true)
            if !isBack { chat.change.unsure = chat.change.begun }
            chat.change.taken = nil
            chat.change.begun = nil
            chat.change.cut = nil
            tellOfFilesLeft(answer)
        } catch {
            say(SessionNotice(id: "bring-back", words: String(localized: "Couldn’t bring the chat back"),
                              action: .init(title: String(localized: "Try again")) { [weak self] in
                                  self?.dismissSaid()
                                  Task { await self?.bringBack() }
                              }), for: .seconds(60))
        }
    }

    var changeFate: SessionChange.Fate {
        guard let sent = chat.change.sent else { return .none }
        guard let entry = store.sender.queue.entries.first(where: { $0.id == sent }) else { return .arrived }
        return entry.state == .notSent ? .refused : .waits
    }

    /// The workspace has said something about the changed message.
    func changeTurned(_ fate: SessionChange.Fate) {
        switch fate {
        case .refused where chat.change.taken != nil:
            // It stands over the field with what is wrong. What it replaced can come back as long as nothing went on.
            say(SessionNotice(id: "undo-change", words: String(localized: "Your changed message wasn’t sent"),
                              action: .init(title: String(localized: "Undo")) { [weak self] in
                                  self?.dismissSaid()
                                  Task { await self?.bringBack() }
                              }), for: .seconds(3_600))
        case .arrived:
            chat.change.taken = nil
            chat.change.sent = nil
            fallthrough
        default:
            if said?.id == "undo-change" { dismissSaid() }
        }
    }

    /// A file that was changed by hand meanwhile stays as it is.
    private func tellOfFilesLeft(_ answer: CloudJSONValue) {
        let fields = answer.objectValue ?? [:]
        let back = fields["restored"]?.arrayValue?.filter { ["conflict", "skipped"].contains($0.objectValue?["result"]?.text) }
        let left = (fields["conflicts"]?.arrayValue?.count ?? 0) + (fields["skipped"]?.arrayValue?.count ?? 0) + (back?.count ?? 0)
        guard left > 0 else { return }
        say(SessionNotice(id: "files-left", words: left == 1 ? String(localized: "1 file stayed as it is")
                              : String(localized: "\(left) files stayed as they are")))
    }
}

private nonisolated extension PromptAttachment {
    /// Nil for a picture that was only in the message itself.
    init?(_ attachment: SessionAttachment) {
        guard let path = attachment.path else { return nil }
        let type = attachment.mimeType ?? "application/octet-stream"
        self.init(id: attachment.id, name: attachment.name, content: .reference(
            path: path, absolutePath: path, mimeType: type, size: attachment.bytes ?? 0,
            kind: attachment.isImage ? .image : type.hasPrefix("text/") ? .text : .file))
    }
}

/// "Put the files back too", between the words and the buttons.
struct SessionFilesSwitch: View {
    let model: SessionModel

    var body: some View {
        @Bindable var chat = model.chat
        HStack(spacing: 8) {
            Text("Put the files back too").boardFont(15, relativeTo: .subheadline).foregroundStyle(ZerosColor.secondary)
                .accessibilityHidden(true)
            Spacer(minLength: 0)
            SessionSwitch(label: String(localized: "Put the files back too"), isOn: $chat.change.putsFilesBack)
                .accessibilityIdentifier("files-back")
        }
    }
}

/// Apple's switch in the app's own white, whose knob then is dark. SwiftUI's can't have another knob.
private struct SessionSwitch: UIViewRepresentable {
    let label: String
    @Binding var isOn: Bool

    func makeUIView(context: Context) -> UISwitch {
        let view = UISwitch()
        view.onTintColor = UIColor(ZerosColor.ink)
        view.addAction(UIAction { [weak view] _ in
            guard let view else { return }
            context.coordinator.changed?(view.isOn)
        }, for: .valueChanged)
        view.setContentHuggingPriority(.required, for: .horizontal)
        return view
    }

    func updateUIView(_ view: UISwitch, context: Context) {
        context.coordinator.changed = { isOn = $0 }
        view.accessibilityLabel = label
        if view.isOn != isOn { view.setOn(isOn, animated: true) }
        view.thumbTintColor = isOn ? UIColor(ZerosColor.canvas) : nil
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor final class Coordinator { var changed: ((Bool) -> Void)? }
}
