import SwiftUI
import UIKit
import ZerosCore

/// Changing a message that the agent has already: the chat starts again from there, and what followed goes away.
struct SessionChange: Equatable {
    /// What was visible when editing started. A newer read cannot authorize deleting a later message.
    var lastMessage: String?
    var revision: Int?
    var userRevision: Int?
    var started: Date?
    var expected: CloudJSONValue?
    /// The files go back to how they were before the message.
    var putsFilesBack = true
    /// The message the workspace took away, until every row that is read has lost it.
    var cut: String?
    /// The same for as long as the chat is open: sending once more doesn't take it away again.
    var begun: String?
    /// The workspace gave no answer, so it may have taken it away.
    var unsure: String?
    /// The number the workspace gave to what it took away. It puts all of it back for as long as the chat hasn't gone on.
    /// Once the changed message is saved, the number is saved with it, for when the chat or the app is opened again.
    var taken: String?

    /// Where the changed message is: nowhere or with the agent, on its way, or here because it couldn't be sent.
    enum Fate: Equatable { case none, waits, refused }
}

extension SessionModel {
    var changesSent: Bool { if case .sent = editing?.message { true } else { false } }

    /// Puts a sent message back into the field, with the files that the workspace still has.
    func change(_ message: SessionMessage) {
        let shown = store.shownRows() ?? store.transcript.value?.read.snapshot
        chat.change.lastMessage = shown.flatMap { $0.rows[$0.messageCount - 1]?.msgId }
        chat.change.revision = shown?.historyState?.revision
        chat.change.userRevision = chat.newest.window?.userRevision
        chat.change.started = Date()
        if chat.change.unsure != message.id { chat.change.expected = nil }
        chat.change.putsFilesBack = true
        edit(.sent(id: message.id), text: message.text)
        composer.restore("", message.attachments.compactMap(PromptAttachment.init))
    }

    /// Sends the changed message in place of the one it was. What can fail beforehand is checked by whoever calls this,
    /// and when `send` still fails, the chat and the files come back. `send` saves the message with what it replaces.
    func replace(_ id: String, by send: (QueuedSend.Replaced?) async throws -> Void) async throws {
        try await startAgain(from: id)
        do {
            try await send(chat.change.taken.map { QueuedSend.Replaced(message: id, reset: $0) })
            chat.change.taken = nil
        } catch {
            await bringBack()
            throw error
        }
    }

    func cannotChangeMessage() -> SendError {
        composer.note = .words(String(localized: "Couldn’t change this message. Try again."))
        return .inProgress
    }

    /// Probe on this socket before stopping anything. Old workers omit the capability.
    private func expectedHistory(for id: String) async throws -> CloudJSONValue? {
        let window = try await requests.request("messages.window", TranscriptLiveWindow.request(key.chatID), timeout: .seconds(20))
        let changed = WorkspaceRequestFailure.refused(code: "CHAT_HISTORY_CHANGED", message: "")
        guard let fields = window.objectValue, fields["cutRevision"] == .bool(true) else {
            if chat.change.expected != nil { throw changed }
            return nil
        }
        // A retry after a lost reply must ask about exactly the same cut, even if it already happened.
        if chat.change.unsure == id, let expected = chat.change.expected { return expected }
        let userRevision = fields["userRevision"]?.integer ?? 0
        guard let revision = fields["historyState"]?.objectValue?["revision"]?.integer,
              let last = fields["messages"]?.arrayValue?.last?.objectValue?["msgId"]?.text,
              chat.change.lastMessage == nil || chat.change.lastMessage == last,
              chat.change.revision == nil || chat.change.revision == revision,
              chat.change.userRevision == nil || chat.change.userRevision == userRevision else { throw changed }

        // History can lag a send still waiting in the queue. Never authorize one that arrived during this edit.
        var after = "0", sequence = "0"
        while true {
            let query = CloudPromptListQuery(chatId: key.chatID, after: after, includePayload: .omitted)
            let page = try await store.transport.prompts(key, query: query)
            if let receipt = page.items.last?.receipt {
                if let started = chat.change.started, (CloudWorkspaceDocument.instant(receipt.acceptedAt) ?? .distantFuture) > started {
                    throw changed
                }
                sequence = receipt.sequence
            }
            guard let next = page.nextAfter else { break }
            guard let position = Int64(next), position > (Int64(after) ?? 0) else { throw changed }
            after = next
        }
        return ["revision": .integer(Int64(revision)), "lastMsgId": .string(last),
                "userRevision": .integer(Int64(userRevision)), "sequence": .string(sequence)]
    }

    /// Takes the message and what followed it out of the chat, right before the changed one is sent.
    func startAgain(from id: String) async throws {
        guard chat.change.begun != id else { return }
        let filesToo = chat.change.putsFilesBack
        var requestedReset = false
        do {
            if isAsleep { guard try await workspaces.start(workspace) else { throw WorkspaceRequestFailure.asleep } }
            var params: [String: CloudJSONValue] = [
                "chatId": .string(key.chatID), "turnId": .string(id), "mode": filesToo ? "filesAndTranscript" : "transcriptOnly",
            ]
            params["expectedHistory"] = try await expectedHistory(for: id)
            chat.change.expected = params["expectedHistory"]
            // The workspace would end the turn too, but then this iPhone took it for a Stop from somewhere else, and what is
            // sent next would wait for Resume.
            if store.sender.canStop, chat.change.unsure != id {
                let result = await store.sender.stopTurn()
                if result == .newerTurn {
                    endEditing(keepingChanges: true)
                    throw SendError.inProgress
                }
                guard result != .notSent, store.sender.stop == .idle else { throw WorkspaceRequestFailure.noAnswer(mayHaveRun: false) }
            }
            requestedReset = true
            let answer = try await requests.request("turns.reset", params, timeout: .seconds(120))
            chat.change.taken = answer.objectValue?["resetId"]?.text
            tellOfFilesLeft(answer)
        } catch SendError.inProgress {
            throw SendError.inProgress
        } catch WorkspaceRequestFailure.refused(code: "CHAT_HISTORY_CHANGED", message: _) {
            endEditing(keepingChanges: true)
            await store.lookUpSummary()
            await store.open(fresh: true)
            await store.sender.refreshDelivered()
            throw SendError.inProgress
        } catch WorkspaceRequestFailure.refused(code: "CLOUD_V2_UNSUPPORTED", message: _) {
            throw cannotChangeMessage()
        } catch WorkspaceRequestFailure.refused where requestedReset && chat.change.expected == nil && chat.change.unsure == id {
            // It isn't there any more: the workspace had done it when its answer got lost.
        } catch {
            if requestedReset, case WorkspaceRequestFailure.noAnswer(mayHaveRun: true) = error { chat.change.unsure = id }
            throw cannotChangeMessage()
        }
        chat.change.begun = id
        chat.change.cut = id
    }

    /// Puts back what the workspace took away for a changed message that didn't go.
    @discardableResult func bringBack() async -> Bool {
        let saved = store.sender.queue.replaced
        guard let taken = chat.change.taken ?? saved?.reset else { return false }
        do {
            let answer = try await requests.request("turns.undoReset", ["resetId": .string(taken)], timeout: .seconds(120))
            // Without a word that it is back, the chat went on, or an earlier try did it and its answer got lost. The next
            // change then takes either for right.
            let isBack = answer.objectValue?["transcriptRestored"] == .bool(true)
            if !isBack { chat.change.unsure = chat.change.begun ?? saved?.message }
            chat.change.taken = nil
            chat.change.begun = nil
            chat.change.cut = nil
            await store.sender.dropReplaced()
            tellOfFilesLeft(answer)
            return isBack
        } catch {
            say(SessionNotice(id: "bring-back", words: String(localized: "Couldn’t bring the chat back"),
                              action: .init(title: String(localized: "Try again")) { [weak self] in
                                  self?.dismissSaid()
                                  Task { await self?.bringBack() }
                              }), for: .seconds(60))
            return false
        }
    }

    var changeFate: SessionChange.Fate {
        let queue = store.sender.queue
        return queue.replacementFailed ? .refused : queue.replaced == nil ? .none : .waits
    }

    /// The chat was opened, or the changed message got somewhere.
    func changeTurned(_ fate: SessionChange.Fate) {
        // Also in a chat that was opened again, what was replaced stays out of sight until every row that is read lost it.
        if let replaced = store.sender.queue.replaced, chat.change.begun == nil {
            chat.change.begun = replaced.message
            chat.change.cut = replaced.message
        }
        switch fate {
        case .refused:
            // It stands over the field with what is wrong. What it replaced can come back as long as nothing went on.
            say(SessionNotice(id: "undo-change", words: String(localized: "Your changed message wasn’t sent"),
                              action: .init(title: String(localized: "Undo")) { [weak self] in
                                  self?.dismissSaid()
                                  Task { await self?.bringBack() }
                              }), for: .seconds(3_600))
        case .none, .waits:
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
