import Observation
import SwiftUI
import UIKit
import ZerosCore

/// How the message field stands on the screen while a chat is open. What you write in it is the `ComposerModel`'s, which
/// lives longer.
@MainActor @Observable
final class SessionField {
    /// Apple's photos panel is open below the field.
    var showsPhotos = false
    /// You tapped the field over the panel, and the keyboard isn't there yet.
    private(set) var waitsForKeyboard = false
    @ObservationIgnored var hasKeyboard = false { didSet { if hasKeyboard { waitsForKeyboard = false } } }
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
        // A little more above the keyboard than today's field has.
        return safeBottom < 50 ? BottomGap.of(safeBottom) : 12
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
    /// Between the open field's words and its buttons, and below those.
    static let barGap: CGFloat = 13
    static let barEdge: CGFloat = 10
    static let head: CGFloat = 44

    /// Where the words stand once the field is open: an open one keeps them where they are when tiles come, since it
    /// grows upwards, and a closed one opens as soon as something was dropped.
    func openWords(_ text: ComposerText, isOpen: Bool) -> CGRect {
        guard !isOpen || words.isEmpty else { return words }
        let width = frame.width + 2 * (ComposerSize.closedMargin - ComposerSize.openMargin)
        let line = UIFontMetrics(forTextStyle: .body).scaledValue(for: 24)
        let room = CGSize(width: width - 2 * ComposerTextView.margin, height: .greatestFiniteMagnitude)
        let written = (text.copied as NSString).boundingRect(
            with: room, options: .usesLineFragmentOrigin, attributes: [.font: UIFont.preferredFont(forTextStyle: .body)], context: nil)
        let lines = max(1, min(CGFloat(ComposerSize.lines), (written.height / UIFont.preferredFont(forTextStyle: .body).lineHeight).rounded()))
        return CGRect(x: frame.midX - width / 2, y: frame.maxY - Self.barEdge - ComposerSize.button - Self.barGap - lines * line,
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
        let composer = composer, field = field
        return ComposerTiles(items: composer.items, waits: composer.waits, thumbnails: composer.thumbnails,
                             flying: composer.flying, actions: ComposerTileActions(
                                open: { field.viewing = $0 },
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
        if let choice = editing?.choice { return SendOptions(choice) }
        return store.sendOptions(optionsRead?.missed == true ? nil : optionsRead?.value)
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
            store.picked = menu.pick(choice)
        }
    }

    /// A new chat in this workspace with the same settings, or with these.
    func newChat(with choice: AgentChoice?, bringing: Bool = false) {
        guard let key = workspaces.startSession(in: workspace, from: store.key.chatID), let new = scope.chats.store(for: key) else { return }
        new.picked = choice ?? store.picked ?? store.lastRun
        guard bringing else { return open(chat: key) }
        let old = composer
        Task {
            await new.composer.takeOver(old)
            open(chat: key)
        }
    }

    // MARK: Sending

    /// While as many messages wait as can, only an answer or a change to one of them goes.
    var canSendMessage: Bool {
        composer.canSend && sendOptions != nil && (editing != nil || desk.takesWords || !store.sender.queue.isFull)
    }

    func send() {
        let composer = composer
        guard !composer.isLeaving else { return composer.send { _ in } }
        guard canSendMessage else { return }
        field.showsPhotos = false
        if said?.id.hasPrefix("removed-") == true { dismissSaid() }
        if composer.items.isEmpty, SessionAnswering.take(composer.text.sent, in: self) { return composer.clear() }
        if composer.items.isEmpty, editing == nil,
           let action = SlashCommands.action(sending: composer.text, agent: agent), perform(action) {
            return composer.clear()
        }
        field.isFull = false
        let asked = editing == nil && !composer.items.isEmpty ? desk.answering : nil
        composer.send { [weak self] content in
            guard let self, let options = self.sendOptions else { throw SendError.notSaved }
            // The words answer what the agent asked as you sent them, and what you brought follows right behind them.
            if let asked, asked == self.desk.answering,
               SessionAnswering.take(composer.text.sent, files: composer.filesOnly, in: self) { return }
            if let editing = self.editing, editing.picked, let saved = self.store.savedAgent, saved != options.agent.rawValue {
                let moving: String? = if case .queued(let id) = editing.message { id } else { nil }
                guard await self.sendInNewChat(content, options: options, moving: moving) else { throw SendError.inProgress }
                await self.store.sender.stopEditing()
            } else if case .queued(let id) = self.editing?.message {
                try await self.store.sender.change(id, to: content, options: self.editing?.picked == true ? options : nil)
            } else {
                let sender = self.store.sender
                if case .sent(let id) = self.editing?.message {
                    try await sender.check(content, options: options)
                    let list = await sender.readChoices()
                    guard self.editing?.message == .sent(id: id), self.sendOptions == options else { throw SendError.inProgress }
                    guard let list else { throw self.cannotChangeMessage() }
                    if list.missing(agent: options.agent.rawValue, model: options.model) != nil {
                        self.desk.blockedEdit = options
                        throw SendError.inProgress
                    }
                    try await self.replace(id) { try await sender.send(content, options: options, first: true, replaced: $0) }
                } else {
                    try await sender.send(content, options: options)
                }
                if let shared = self.shared { self.scope.shared?.sent(to: shared) }
            }
            self.endEditing()
        }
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
        // Claude does it when it reads the words. Nothing turns Fast on in Cloud yet.
        case .compact, .fast: return false
        }
        return true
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
