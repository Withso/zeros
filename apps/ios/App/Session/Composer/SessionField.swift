import Observation
import SwiftUI
import UIKit
import ZerosCore

/// How the message field stands on the screen while a chat is open. What you write in it is the `ComposerModel`'s, which
/// lives longer.
@MainActor @Observable
final class SessionField {
    #if DEBUG
    var focusSampleWhenLoaded = false
    #endif
    /// Apple's photos panel is open below the field.
    var showsPhotos = false
    /// You tapped the field over the panel, and the keyboard isn't there yet.
    private(set) var waitsForKeyboard = false
    @ObservationIgnored var hasKeyboard = false { didSet { if hasKeyboard { waitsForKeyboard = false } } }
    /// The editor that took this chat's keyboard. The compact field may remove it as focus changes.
    @ObservationIgnored weak var editor: UITextView?
    /// The field reaches from the title to the keyboard.
    var isFull = false
    /// The words fill the field as high as it gets by itself.
    var overflows = false
    /// What you hold over the chat.
    var hover: ComposerHover?
    /// The tile that is open in Apple's viewer.
    var viewing: String?
    /// Goes up when the menu of agents and models should open by itself.
    var menuOpenings = 0
    let voice = VoiceInput(givesUpAfter: .seconds(10))
    /// The list of "@", "/" and "#".
    var picking: ComposerPicking?

    /// Where the chat is on the screen: from right under the title to the keyboard, or to the home indicator.
    var room = Room()
    /// The field's height with everything right above it, while it isn't as high as the chat.
    @ObservationIgnored var small: CGFloat = 0
    /// The whole field, and its words, in the window.
    @ObservationIgnored var frame = CGRect.zero
    @ObservationIgnored var words = CGRect.zero
    /// The photos panel's height, from the screen's bottom.
    var panel: CGFloat = ComposerPhotosPanel.top

    /// The field stands above the panel, and the keyboard's own room doesn't count: that is gone at once when the panel
    /// opens, while its height is told a moment later, and the chat fell into the room between.
    var isAbovePanel: Bool { showsPhotos || waitsForKeyboard }

    /// The keyboard takes the panel's place. The field stays up until it comes, or for a moment where none does.
    func closePhotosForKeyboard() {
        guard showsPhotos else { return }
        showsPhotos = false
        guard !hasKeyboard else { return }
        waitsForKeyboard = true
        Task {
            try? await Task.sleep(for: .milliseconds(700))
            waitsForKeyboard = false
        }
    }

    /// From the field to the safe area below it.
    func gap(_ safeBottom: CGFloat) -> CGFloat {
        if isAbovePanel { return panel + ComposerSize.cardGap - BottomGap.ofWindow }
        return ComposerSize.bottomGap(safeBottom)
    }

    nonisolated struct Room: Equatable, Sendable {
        var top: CGFloat = 0
        var bottom: CGFloat = 0
        /// The safe area below it.
        var safeBottom: CGFloat = 0
    }

    /// As high as the chat. Not measured on the field itself: that moves while it grows, and would grow on.
    var tall: CGFloat { max(200, room.bottom - gap(room.safeBottom) - room.top - Self.edge) }

    /// How high the field and everything right above it stand while it grows to the whole chat and back, from 0 to 1. Nil
    /// leaves it to what they hold. Growing has a height from its very first moment: without one the field would be as
    /// high as the chat for that moment, and SwiftUI would then bring its words back from as far below.
    func height(grown: CGFloat) -> CGFloat? {
        isFull || grown > 0 ? small + (tall - small) * min(max(grown, 0), 1) : nil
    }

    /// Between the title and a field that is as high as the chat.
    static let edge: CGFloat = 4
    static let head: CGFloat = 44

    /// Where the words stand once the field is open: an open one keeps them where they are when tiles come, since it
    /// grows upwards, and a closed one opens as soon as something was dropped.
    func openWords(_ text: ComposerText, isOpen: Bool) -> CGRect {
        guard !isOpen || words.isEmpty else { return words }
        let width = frame.width + 2 * (ComposerSize.fieldMargin - ComposerSize.openMargin)
        let line = UIFontMetrics(forTextStyle: .body).scaledValue(for: 24)
        let room = CGSize(width: width - 2 * ComposerTextView.margin, height: .greatestFiniteMagnitude)
        let written = (text.copied as NSString).boundingRect(
            with: room, options: .usesLineFragmentOrigin, attributes: [.font: UIFont.preferredFont(forTextStyle: .body)], context: nil)
        let lines = max(1, min(CGFloat(ComposerSize.lines), (written.height / UIFont.preferredFont(forTextStyle: .body).lineHeight).rounded()))
        return CGRect(x: frame.midX - width / 2, y: frame.maxY - ComposerSize.belowWords - lines * line,
                      width: width, height: lines * line)
    }
}

extension SessionModel {
    /// The field shows its words and buttons in two rows. At rest it is one round line.
    var fieldIsOpen: Bool {
        !field.voice.active && (fieldFocused || field.showsPhotos || !composer.items.isEmpty || editing != nil)
    }

    /// The row of tiles above the words.
    var composerTiles: ComposerTiles {
        let composer = composer
        return ComposerTiles(items: composer.items, waits: composer.waits, thumbnails: composer.thumbnails,
                             flying: composer.flying, actions: ComposerTileActions(
                                open: { [weak self] in self?.openTile($0) },
                                remove: { [weak self] in self?.remove(tile: $0) },
                                retry: { composer.retry($0) },
                                move: { composer.move($0, to: $1) },
                                usePictures: { composer.usePictures(of: $0) }))
    }

    private func remove(tile id: String) {
        guard let undo = composer.remove(id) else { return }
        say(SessionNotice(id: "removed-" + id, words: String(localized: "Removed"),
                          action: SessionNotice.Action(title: String(localized: "Undo")) { [weak self] in
                              undo()
                              self?.dismissSaid()
                          }))
    }

    // MARK: The agent

    private var optionsRead: Resource<AgentOptionsRead>? { workspaces.agentOptions(workspace) }

    var agentOptions: CloudAgentOptions? {
        if case .options(let options) = optionsRead?.value { options } else { nil }
    }

    /// What the next message runs with; nil where the workspace offers no agent this app can use.
    var sendOptions: SendOptions? {
        if var choice = editing?.choice {
            if choice.speed == nil, agentOptions?.model(choice)?.supportsFast != nil { choice.speed = .off }
            return store.sending(choice)
        }
        return store.sendOptions(optionsRead?.value)
    }

    var agentMenu: ComposerAgentMenu? {
        ComposerAgentMenu(agentOptions, wanted: store.picked ?? store.lastRun, savedAgent: store.savedAgent, edit: editing?.choice,
                          couldntLoad: optionsRead?.missed == true, isTryingAgain: optionsRead?.loading == true)
    }

    var agent: String { agentMenu?.now.agent ?? store.savedAgent ?? "" }

    func choose(_ choice: ComposerAgentMenu.Choice) {
        guard let menu = agentMenu else { return }
        switch choice {
        case .retry:
            Task { await workspaces.loadAgentOptions(workspace) }
        case _ where editing != nil:
            let picked = menu.pick(choice)
            pickForEdit(agentOptions?.requested(picked, keeping: nil) ?? picked)
        // The server takes one agent for each chat, so another one starts a new chat, and what you wrote goes along.
        case .agent where store.savedAgent != nil:
            newChat(with: menu.pick(choice), bringing: true)
        default:
            let pick = menu.pick(choice)
            store.picked = pick
            if canStartChat { newDraft.rememberWorkspaceChoice(pick) }
        }
    }

    /// A new chat in this workspace with the same settings, or with these.
    func newChat(with choice: AgentChoice?, bringing: Bool = false) {
        guard let key = workspaces.startSession(in: workspace, from: store.key.chatID, fresh: bringing && composer.isLeaving),
              let new = scope.chats.store(for: key) else { return }
        if let choice { new.picked = choice }
        else if new.picked == nil, new.savedAgent == nil {
            new.picked = store.nextChatChoice
        }
        guard bringing, !composer.isLeaving else { return open(chat: key) }
        let old = composer
        Task {
            await new.composer.takeOver(old)
            open(chat: key)
        }
    }

    // MARK: Sending

    /// While as many messages wait as can, only an answer or a change to one of them goes.
    var canSendMessage: Bool {
        !desk.blocksWriting && composer.canSend && sendOptions != nil && (editing != nil || desk.takesWords || !store.sender.queue.isFull)
    }

    func send() {
        let composer = composer
        // Only the Stop button cancels a pending send. Return cannot pass it.
        guard !composer.isLeaving, canSendMessage, let options = sendOptions else { return }
        field.showsPhotos = false
        if said?.id.hasPrefix("removed-") == true { dismissSaid() }
        if composer.items.isEmpty, SessionAnswering.take(composer.text.sent, in: self) { return composer.clear() }
        if composer.items.isEmpty, editing == nil,
           let action = SlashCommands.action(sending: composer.text, agent: agent), perform(action) {
            return composer.clear()
        }
        field.isFull = false
        let target: WaitingUpload.Target
        switch editing?.message {
        case .queued(let id): target = .queued(id, picked: editing?.picked == true)
        case .sent(let id): target = .sent(id, picked: editing?.picked)
        case nil:
            if !composer.text.isBlank, let question = desk.answering { target = .answer(question) }
            else { target = .message }
        }
        store.screen = self
        var upload = WaitingUpload(target: target, text: composer.text, items: composer.items.filter { !$0.staysBehind },
                                   agent: options.agent, model: options.model, effort: options.effort, speed: options.speed,
                                   permissionMode: options.permissionMode, preamble: store.sender.preamble?.text,
                                   sideChatBreaks: store.sender.preamble?.breaks)
        upload.stopCountAtTap = store.sender.lastStopCount
        if case .message = target, canStartChat, let choice = agentMenu?.now { newDraft.rememberWorkspaceChoice(choice) }
        store.submit(upload)
    }

    /// Leaves a waiting message as it was.
    func stopEditing() {
        endEditing()
        Task { await store.sender.stopEditing() }
    }

    /// False when the words have to go to the agent after all.
    @discardableResult func perform(_ action: SlashChoice.Action) -> Bool {
        switch action {
        case .newChat: newChat(with: nil)
        case .chooseModel: field.menuOpenings += 1
        case .plan:
            guard let menu = agentMenu else { return true }
            choose(menu.isPlan ? ComposerAgentMenu.planOff : .mode(CloudPromptPermissionMode.plan.rawValue))
        case .ultracode: choose(.effort("ultracode"))
        case .showTools: showTools()
        // Leave typed commands for the provider.
        case .compact, .fast: return false
        }
        return true
    }
}

private extension WaitingUpload {
    @MainActor var edit: SessionEditing? {
        let choice = AgentChoice(agent: agent.rawValue, model: model ?? "", effort: effort, speed: speed,
                                 permissionMode: permissionMode?.rawValue ?? "")
        switch target {
        case .queued(let id, let picked): return SessionEditing(message: .queued(id: id), choice: choice, picked: picked)
        case .sent(let id, let picked): return SessionEditing(message: .sent(id: id), choice: choice, picked: picked == true)
        case .message, .answer: return nil
        }
    }
}

extension ChatStore {
    func resume(_ upload: WaitingUpload) async {
        if let edit = upload.edit { editing = edit }
        await composer.recover(upload, editing: editing != nil)
        guard upload.needsSave != true else { return }
        guard composer.canSend else {
            if case .queued = upload.target { composer.keepEditing(upload) }
            else { try? await sender.keepUpload(nil) }
            return
        }
        submit(upload, resuming: true)
    }

    fileprivate func submit(_ upload: WaitingUpload, resuming: Bool = false) {
        if case .message = upload.target, !resuming { sender.submittedMessage() }
        let waits = resuming || upload.items.contains { if case .uploaded = $0.state { false } else { true } }
        composer.send(upload: waits ? upload : nil, userInitiated: !resuming) { [weak self] content in
            guard let self, screen?.desk.blocksWriting != true else { throw SendError.notSaved }
            let selected = SendOptions(agent: upload.agent, model: upload.model, effort: upload.effort, speed: upload.speed,
                                       permissionMode: upload.permissionMode)
            var options = selected
            options.preamble = .fixed(upload.preamble.map { .saved($0, breaks: upload.sideChatBreaks) })
            var ready = upload
            ready.items = upload.items.map { tapped in composer.items.first { $0.id == tapped.id } ?? tapped }
            if let savedAgent, savedAgent != upload.agent.rawValue {
                guard let edit = upload.edit, edit.picked, let screen else { throw SendError.notSaved }
                let moving: String? = if case .queued(let id) = edit.message { id } else { nil }
                guard await screen.sendInNewChat(content, options: options, moving: moving, edited: ready,
                                                  waitedForFiles: waits) else { throw SendError.inProgress }
                await sender.stopEditing()
            } else {
                let files = ready.items.isEmpty ? nil : ready
                switch upload.target {
                case .answer(let id):
                    guard let screen, screen.canWrite, screen.desk.answering == id,
                          screen.desk.take(content.text, files: composer.filesOnly, fileOptions: options) else {
                        composer.returnWords(upload.text)
                        throw SendError.inProgress
                    }
                    return
                case .queued(let id, let picked):
                    try await sender.change(id, to: content, options: picked ? options : nil, files: files)
                case .sent(let id, _):
                    guard let screen else { throw SendError.notSaved }
                    try await sender.check(content, options: options)
                    let list = await sender.readChoices()
                    guard editing?.message == .sent(id: id), screen.sendOptions == selected,
                          !screen.desk.blocksWriting else { throw SendError.inProgress }
                    guard let list else { throw screen.cannotChangeMessage() }
                    if list.missing(agent: options.agent.rawValue, model: options.model) != nil {
                        screen.desk.blockedEdit = selected
                        throw SendError.inProgress
                    }
                    try await screen.replace(id) { try await self.sender.send(content, options: options, first: true, replaced: $0) }
                    if let shared = screen.shared { screen.scope.shared?.sent(to: shared) }
                case .message:
                    try await sender.send(content, options: options, id: waits || files != nil ? upload.id : nil,
                                          files: ready, waitedForFiles: waits)
                    if let screen, let shared = screen.shared { screen.scope.shared?.sent(to: shared) }
                    return
                }
            }
            editing = nil
            screen?.desk.blockedEdit = nil
            composer.endEditing()
        }
    }
}

/// Tells where a view stands in the window. Inside a sheet, SwiftUI's own places are the sheet's.
struct ComposerPlaceReader: UIViewRepresentable {
    let moved: (CGRect) -> Void

    func makeUIView(context: Context) -> Reader { Reader() }

    func updateUIView(_ view: Reader, context: Context) { view.moved = moved }

    final class Reader: UIView {
        var moved: (CGRect) -> Void = { _ in }
        private var last = CGRect.null

        override func didMoveToWindow() {
            super.didMoveToWindow()
            setNeedsLayout()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            // The sheet gets its place only after this.
            Task { read() }
        }

        private func read() {
            guard window != nil else { return }
            let place = convert(bounds, to: nil)
            guard place != last else { return }
            last = place
            moved(place)
        }
    }
}
