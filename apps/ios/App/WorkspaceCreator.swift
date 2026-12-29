import SwiftUI
import ZerosCore

/// Why a new workspace wasn't made, or its first message wasn't sent.
nonisolated enum CreateFailure: Equatable {
    /// The server refused the request as it stands, with its code.
    case refused(String)
    /// No answer, or a passing failure. Trying again reuses the same create, so nothing is made twice.
    case unreachable
    /// The create couldn’t be read from or saved on this iPhone before it left, so it wasn’t sent.
    case notSaved
    /// The workspace exists, but its first session couldn't start here.
    case noSession
    /// The workspace and its session exist, but the message waits in the session's composer.
    case unsent
    /// The workspace and its session exist, but the phone couldn't confirm the message arrived: Check in the session
    /// finds out, and never sends it twice.
    case unconfirmed

    var message: LocalizedStringKey {
        switch self {
        case .unreachable: return "Couldn’t reach Zeros. Your message is still here. Try again."
        case .notSaved: return "Couldn’t use this iPhone’s storage, so nothing was sent. Try again."
        case .noSession: return "The workspace was created, but your message wasn’t sent. Open it from Home."
        case .unsent: return "The workspace was created, but your message wasn’t sent yet. Open the session to send it."
        case .unconfirmed:
            return "The workspace was created, but your message’s delivery is unconfirmed. Open the session to check it."
        case .refused(let code): return Self.refusal(code)
        }
    }

    private static func refusal(_ code: String) -> LocalizedStringKey {
        switch code {
        case "cloud_computer_build_required", "cloud_computer_rebuild_required":
            return "Build the Cloud Computer in Zeros on your Mac first."
        case "cloud_computer_preparing": return "The Cloud Computer is preparing. Try again in a minute."
        case "cloud_computer_preparation_failed": return "The Cloud Computer couldn’t be prepared. Zeros tries again automatically."
        case "cloud_unavailable": return "Cloud workspaces aren’t available for this organization."
        case "repository_branch_not_found": return "That branch no longer exists. Pick another."
        case "repository_branch_required": return "Pick a branch for this repository."
        default:
            if code.hasPrefix("github_") || code == "cloud_source_review_required" {
                return "Cloud’s GitHub connection can’t reach this repository. Check it in Zeros on your Mac."
            }
            return "Couldn’t create the workspace."
        }
    }
}

/// A message written for a workspace still on its way: it waits in the new session's card until the workspace exists.
nonisolated struct PendingMessage: Identifiable, Sendable, Equatable {
    let id: String
    let text: String
    let attachments: [PromptAttachment]
}

/// A new workspace from the moment you send until its session opens (Decision 8): what it is made from, and the
/// messages that wait for it.
nonisolated struct PendingWorkspace: Sendable, Equatable {
    /// Which send this is, counted from one: words spoken under its screen stay with it, wherever they land.
    let round: Int
    let request: CloudWorkspaceCreateRequest
    /// The board's "From main · Cloud · Claude Code": the base branch and the agent's name, as picked.
    let branch: String?
    let agentName: String?
    let agent: AgentChoice?
    var messages: [PendingMessage] = []
    /// A try is on its way.
    var running = false
    /// When the last try began, for the card's timer.
    var since: Date?
    var failure: CreateFailure?
    /// The workspace exists and its messages went to its session: nothing here can be edited or tried again.
    var made = false
}

/// A new cloud workspace and its first message, kept while you move around the app, as a chat keeps its draft.
@MainActor @Observable
final class WorkspaceDraft: AttachmentComposer {
    private(set) var repository: RepositoryChoice?
    /// The picked base branch. Nil starts from the branch the Cloud Computer installed, as on the Mac.
    var branch: String?
    var text = ""
    /// Photos and files for the next message. Kept only in memory, like a chat's.
    var attachments: [DraftAttachment] = []
    var picked: AgentChoice?
    /// Why the last workspace wasn't made, shown in this composer once its session's screen has gone.
    var failure: CreateFailure?
    /// The workspace on its way, shown as its session (Decision 8).
    private(set) var pending: PendingWorkspace?
    /// The session a create opened while its screen showed, for that screen to turn into.
    var opened: ChatCacheKey?
    /// The waiting session's screen is in the navigation path, or about to be: a try that ends then waits for it.
    var pendingShown = false
    /// The try on its way, so a test can wait for it.
    private(set) var attempt: Task<ChatCacheKey?, Never>?
    /// Sessions creates opened with words or files the server hasn't taken, the one whose words came last at the end.
    /// Such a session isn't listed anywhere until a message creates it, so each keeps a way back here until the server
    /// lists it or nothing waits there: its composer is empty and the server took every message saved there. Their
    /// stores are held, so the composer you come back to is the one you left.
    private(set) var unsent: [(chat: ChatCacheKey, store: ChatStore)] = []
    /// The session the New workspace screen gave its place to: its way back shows once that screen shows again, not
    /// while it gives way.
    private var opening: ChatCacheKey?
    /// Sends so far: each one's waiting screen is its own, however late its words land.
    private var rounds = 0
    /// The sessions that took a waiting screen's place, by its send: words spoken there that arrive late go to that
    /// session's composer, never to a later one's.
    @ObservationIgnored private var handedTo: [Int: ChatCacheKey] = [:]
    /// Photos and files still being read when they moved to that session's composer, where they land once read.
    @ObservationIgnored private var moved: [String: ComposerModel] = [:]
    private var intent = CloudCreateIntent()
    /// Whether `intent` holds what was saved for this organization yet.
    private var restored = false
    private var valid = true
    private let journal: (any CreateJournal)?
    private let owner: OrganizationKey?
    private let uuid: () -> UUID

    init(journal: (any CreateJournal)? = nil, owner: OrganizationKey? = nil, uuid: @escaping () -> UUID = UUID.init) {
        self.journal = journal
        self.owner = owner
        self.uuid = uuid
    }

    var composedText: String { text }

    /// A workspace is being made: the New workspace composer waits for it.
    var creating: Bool { pending?.running == true }

    /// Text or a photo or file that is ready; nothing still preparing or unreadable.
    var canQueue: Bool {
        let content = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachments.contains { $0.ready != nil }
        return content && attachments.allSatisfy(\.canSend)
    }

    /// A repository and something to send, with no other workspace on its way.
    var canCreate: Bool { repository != nil && canQueue && pending == nil }

    func choose(_ choice: RepositoryChoice) {
        if repository?.id != choice.id { branch = nil }
        repository = choice
    }

    /// What the new workspace is likely to offer, from one you made here; its own list decides once it exists.
    fileprivate func agentChoice(in store: WorkspaceStore) -> (options: CloudAgentOptions, choice: AgentChoice)? {
        guard let source = store.agentSource, case .options(let options) = store.agentOptions(source)?.value,
              let choice = options.requested(picked, keeping: nil) else { return nil }
        return (options, choice)
    }

    /// Sending opens the new workspace's session at once, as on the board (Decision 8): the message waits in its card
    /// while the workspace is made and the agent starts. False when nothing was sent.
    @discardableResult
    func send(in scope: OrganizationStores, agentName: String? = nil) -> Bool {
        guard canCreate, let repository else { return false }
        let request = CloudWorkspaceCreateRequest(organizationId: scope.key.organizationID, repository: repository.repository,
                                                  baseBranch: branch)
        guard request.isValid else {
            failure = .refused("invalid_request")
            return false
        }
        failure = nil
        // Only this workspace's session may open the screens that wait for it.
        opened = nil
        opening = nil
        rounds += 1
        pending = PendingWorkspace(round: rounds, request: request, branch: branch ?? repository.defaultBranch,
                                   agentName: agentName, agent: agentChoice(in: scope.workspaces)?.choice ?? picked)
        enqueue()
        retry(in: scope)
        return true
    }

    /// Sends and waits for the workspace: the session it opened, or nil when it wasn't made.
    func create(in scope: OrganizationStores) async -> ChatCacheKey? {
        guard send(in: scope) else { return nil }
        return await attempt?.value
    }

    /// The composer under a workspace on its way: the message joins its card, and after a failed try the card goes
    /// again with it.
    func queue(in scope: OrganizationStores) {
        // Once the workspace exists, what you write waits in the composer and carries on into the session.
        guard pending?.made == false, canQueue else { return }
        enqueue()
        if !creating { retry(in: scope) }
    }

    /// Tries again with the same create, so a workspace the last try made isn't made twice.
    func retry(in scope: OrganizationStores) {
        guard var next = pending, !next.running, !next.made, !next.messages.isEmpty else { return }
        next.running = true
        // The real clock, as the card's timer counts from it.
        next.since = Date()
        next.failure = nil
        pending = next
        let request = next.request, round = next.round
        attempt = Task { await run(request, round: round, in: scope) }
    }

    /// The message leaves the card and goes back to the composer, ahead of anything written there since.
    func edit(_ id: String) {
        guard let message = remove(id) else { return }
        text = text.isEmpty ? message.text : message.text + "\n\n" + text
        restore(message.attachments)
    }

    @discardableResult
    func remove(_ id: String) -> PendingMessage? {
        guard pending?.made == false, let index = pending?.messages.firstIndex(where: { $0.id == id }) else { return nil }
        let message = pending?.messages.remove(at: index)
        // Nothing left that wasn't sent: the card goes, and the next message you send tries again.
        if pending?.messages.isEmpty == true, pending?.running == false { pending?.failure = nil }
        return message
    }

    /// The waiting session's screen went away. A try still on its way carries on; otherwise what never reached a
    /// session comes back to the New workspace composer, with why it wasn't sent.
    func leftPending() {
        guard let pending, !pending.running else { return }
        if !pending.made { giveBack(pending.messages) }
        // A made workspace's card has no failure; words its session couldn't send say so here already.
        if let reason = pending.failure { failure = reason }
        self.pending = nil
        opened = nil
    }

    /// Messages that never reached a session go back into the composer, ahead of anything written there since.
    private func giveBack(_ messages: [PendingMessage]) {
        let texts = messages.map(\.text).filter { !$0.isEmpty }
        if !texts.isEmpty { text = (texts + (text.isEmpty ? [] : [text])).joined(separator: "\n\n") }
        restore(messages.flatMap(\.attachments))
    }

    /// What the composer holds joins the waiting messages. One that doesn't fit stays for the next message, as in a
    /// chat; the rest went with it or can't go at all.
    private func enqueue() {
        let files = attachments.compactMap(\.ready)
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty else { return }
        pending?.messages.append(PendingMessage(id: uuid().uuidString.lowercased(), text: text, attachments: files))
        text = ""
        attachments.removeAll { if case .wontFit = $0.state { false } else { true } }
        refit()
    }

    private func fail(_ reason: CreateFailure) {
        pending?.running = false
        // Every message was edited back or deleted meanwhile: the card goes, and the next message you send tries
        // again. A workspace that exists can't be tried again, so it still says why.
        let holding = pending?.messages.isEmpty == false || pending?.made == true
        pending?.failure = holding ? reason : nil
        // Nobody is looking at its session: the messages wait in the New workspace composer instead.
        if !pendingShown { leftPending() }
    }

    /// Creates the workspace, starts a session in it and hands the waiting messages to that session's own durable
    /// queue, in order. Returns that session.
    private func run(_ request: CloudWorkspaceCreateRequest, round: Int, in scope: OrganizationStores) async -> ChatCacheKey? {
        // A create cut short when the app closed is saved: the same request again reuses its key. Until the journal
        // answers, it is unknown whether one is saved, so nothing gets a new key.
        if !restored, let journal, let owner {
            do { intent = try await journal.createIntent(owner.account, organizationID: owner.organizationID) } catch {
                fail(.notSaved)
                return nil
            }
            restored = true
        }
        // The account or organization changed meanwhile: this draft no longer speaks for it.
        guard valid else { return nil }
        // Kept after a refusal too: a replay can be refused after the server already made the workspace, and the
        // same key then finds it instead of making another.
        let key = intent.key(for: request) { uuid().uuidString.lowercased() }
        if let journal, let owner {
            do { try await journal.save(intent, account: owner.account, organizationID: owner.organizationID) } catch {
                fail(.notSaved)
                return nil
            }
        }
        let workspace: ChatCacheKey.Workspace
        do {
            workspace = try await scope.workspaces.create(request, key: key)
        } catch let refusal as CloudRefusal {
            fail(.refused(refusal.code))
            return nil
        } catch {
            fail(.unreachable)
            return nil
        }
        guard valid else { return nil }
        pending?.made = true
        intent.finish()
        // Awaited, so it can't land after the next create's own save.
        if let journal, let owner { try? await journal.save(intent, account: owner.account, organizationID: owner.organizationID) }
        Task { await scope.workspaces.load() }
        guard let chat = scope.workspaces.startSession(in: workspace), let store = scope.chats.store(for: chat) else {
            // The workspace exists, so trying again would make another: its messages come back to the composer.
            giveBack(pending?.messages ?? [])
            pending?.messages = []
            fail(.noSession)
            return nil
        }
        store.picked = pending?.agent
        await scope.workspaces.loadAgentOptions(workspace)
        let read = scope.workspaces.agentOptions(workspace)?.value
        // The first workspace in an organization may have had no list to show before creation.
        if store.picked == nil {
            switch read {
            case .options(let list): store.picked = list.choice(preferring: nil)
            case .notServed: store.picked = AgentChoice(agent: CloudAgentID.claude.rawValue, model: "", permissionMode: "")
            case nil: break
            }
        }
        let options = store.sendOptions(read)
        var left: [PendingMessage] = []
        // Photos rarely fit inside a message: then they go up first, from the session's composer, and it goes by itself.
        var goes = options != nil
        // Messages added while this ran go too, after the ones before them. After one that couldn't go, the rest wait
        // with it, so none goes ahead of it.
        while valid, let message = pending?.messages.first {
            pending?.messages.removeFirst()
            if left.isEmpty, let options {
                do {
                    try await store.sender.send(message.text, attachments: message.attachments, options: options)
                    continue
                } catch SendError.tooLarge where !message.attachments.isEmpty {} catch { goes = false }
            }
            left.append(message)
        }
        guard valid else { return nil }
        let showing = pendingShown
        // No agent this app can send with, or a send wasn't saved: the session shows why, with the words in its
        // composer.
        let words = left.map(\.text).filter { !$0.isEmpty }
        let files = left.flatMap(\.attachments)
        let held = !words.isEmpty || !files.isEmpty
        if held {
            store.composer.restore(words.joined(separator: "\n\n"), files)
            // What is written under them goes only when you send it, so then all of it waits for you.
            goes = goes && !(showing && (!text.isEmpty || !attachments.isEmpty))
        }
        // What the composer under the waiting session holds, typed, edited back out of its card or still being read,
        // goes where that composer goes: into the session while its screen shows, otherwise it stays in the New
        // workspace composer, which shows the same words.
        if showing {
            handOver(to: store)
            opened = chat
            handedTo[round] = chat
        } else if !held, presenting != nil {
            // You left its screen for the New workspace one, which waited for it: the session opens there instead,
            // with what that composer holds. Words still being read from the screen you left follow them there.
            handOver(to: store)
            opened = chat
            handedTo[round] = chat
            opening = chat
        }
        // Saved from here on, also while no screen shows it.
        if !store.composer.isEmpty { Task { await store.composer.load() } }
        if held, goes, let options {
            store.composer.send { [weak store] content in
                guard let store else { throw SendError.notSaved }
                try await store.sender.send(content, options: options, waits: true)
            }
        }
        // Nothing lists the session until the server takes a message there, and one only saved on this iPhone may
        // never leave it. Until then what waits there, in its composer or saved for the server, keeps a way back, and
        // so do words spoken there that land later.
        if Self.waits(in: store) { keepWayBack(to: chat, store: store) }
        pending?.running = false
        // The screen that shows it turns into the session, then lets it go; with no screen it goes now.
        if !showing { pending = nil }
        return chat
    }

    /// The composer's words and files move into the session's composer, after any words already there. A photo or
    /// file still being read moves too, and lands there once read.
    private func handOver(to store: ChatStore) {
        for attachment in attachments where attachment.state == .preparing { moved[attachment.id] = store.composer }
        store.composer.add(text, attachments)
        text = ""
        attachments = []
    }

    func imported(_ attachment: DraftAttachment) {
        if let composer = moved.removeValue(forKey: attachment.id) { composer.arrived(attachment) } else { place(attachment) }
    }

    /// Whether the session made for this send took its waiting screen's place.
    func handed(_ round: Int) -> Bool { handedTo[round] != nil }

    /// Words spoken under a send's waiting screen that arrive after that screen turned into its session go to that
    /// session's composer, even once a later send has its own; otherwise they stay here. Neither sends them.
    func keep(spoken words: String, in scope: OrganizationStores, from round: Int) {
        guard !words.isEmpty else { return }
        if let chat = handedTo[round], let store = scope.chats.store(for: chat) {
            store.composer.add(spoken: words)
            if Self.waits(in: store) { keepWayBack(to: chat, store: store) }
        } else {
            text = VoiceText.join(text, words)
        }
    }

    /// The New workspace screen's way back to a session the server doesn't list, with words or files it hasn't taken,
    /// beside any other session's that still waits. Words that land in a session move its way back to the end: Open
    /// session goes first to the session whose words came last.
    private func keepWayBack(to chat: ChatCacheKey, store: ChatStore) {
        unsent.removeAll { $0.chat == chat }
        unsent.append((chat: chat, store: store))
    }

    /// A session's unsent words still wait there: in its composer, or saved there with the server yet to take them. A
    /// message on its way proves nothing about what is still in the composer, and one being saved can come back to it.
    /// A session the server lists needs no way back, and nor does a session with nothing left to send.
    private static func waits(in store: ChatStore) -> Bool {
        let listed = store.metadata != nil || store.transcript.value?.groups.isEmpty == false
        let held = !store.draft.isEmpty || store.hasFiles || !store.sender.queue.entries.isEmpty
        return !listed && held
    }

    /// What the New workspace screen shows a way back for: words still waiting in a session, but not a session that
    /// holds only messages on their way, nor the one that screen is giving its place to.
    var unsentWaits: Bool { shownWayBack != nil }

    /// The latest session the New workspace screen shows a way back for.
    private var shownWayBack: ChatStore? { unsent.last { $0.chat != opening && Self.shows($0.store) }?.store }

    /// A session's unsent words wait, and not only as messages on their way: the first posted with no answer yet,
    /// while the phone still finds out whether it arrived, and the rest queued behind it. One that comes back unsent,
    /// or that the phone couldn't confirm, shows again, as its way back stays meanwhile. So does one whose files go up.
    private static func shows(_ store: ChatStore) -> Bool {
        let sender = store.sender
        let first = sender.queue.entries.first?.state
        let onTheirWay = first == nil || first == .sending || (first == .unconfirmed && sender.confirming)
        let written = !store.composer.isLeaving && (!store.draft.isEmpty || store.hasFiles)
        return waits(in: store) && (written || !onTheirWay)
    }

    /// Why the last workspace wasn't made, or else that a session's words weren't sent while they still wait, or that
    /// the phone couldn't confirm the message there arrived. Why a later try failed, shown since, stays.
    var shownFailure: CreateFailure? {
        if let failure { return failure }
        guard let store = shownWayBack else { return nil }
        let onlyUnconfirmed = store.draft.isEmpty && !store.hasFiles
            && store.sender.queue.entries.first?.state == .unconfirmed
        return onlyUnconfirmed ? .unconfirmed : .unsent
    }

    /// The New workspace screen shows: each way back whose words no longer wait goes, and the one to the session that
    /// screen gave its place to shows again.
    func settleUnsent() {
        opening = nil
        unsent.removeAll { !Self.waits(in: $0.store) }
    }

    /// The latest session the screen shows a way back for, as you left it; the others' ways back stay for their turn,
    /// and a later one holding only messages on their way is never opened in its place. Nil once there is nothing to
    /// go back for.
    func openUnsent(in scope: OrganizationStores) -> ChatCacheKey? {
        settleUnsent()
        while let index = unsent.lastIndex(where: { Self.shows($0.store) }) {
            let latest = unsent[index]
            if scope.chats.store(for: latest.chat) === latest.store { return latest.chat }
            // Its workspace's access ended meanwhile: the session can't open.
            unsent.remove(at: index)
        }
        return nil
    }

    /// The account or organization changed: nothing here belongs to the next one.
    func invalidate() {
        repository = nil
        branch = nil
        text = ""
        attachments = []
        picked = nil
        failure = nil
        unsent = []
        opening = nil
        handedTo = [:]
        moved = [:]
        pending = nil
        opened = nil
        pendingShown = false
        // What was saved went with the account's data, or stays for this organization's next visit.
        intent = CloudCreateIntent()
        restored = false
        valid = false
    }

    /// The creator screen on display, so a create finishing after you left doesn't move a later one.
    var presenting: UUID?

}

/// Home's composer for a new cloud workspace: a repository, its base branch, the agent, and the first message.
struct WorkspaceCreator: View {
    enum Presentation { case page, sheet }

    let scope: OrganizationStores
    /// A sheet over Home, as on the board; the system sheet is the glass, so the composer drops its own.
    var presentation: Presentation = .page
    /// Opened from a composer's mic: the sheet starts listening instead of raising the keyboard.
    var listening = false
    /// Opens the waiting session, or a session, in place of this screen. False when you are no longer on it.
    let opened: (Route) -> Bool
    @State private var sheet: Sheet?
    @State private var screen = UUID()
    @State private var voice = VoiceInput()
    /// The sheet's height, fitted to the composer as on the board rather than a fixed detent.
    @State private var fitted: CGFloat?
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    private enum Sheet: Int, Identifiable {
        case repositories, branches, agent
        var id: Self { self }
    }

    private var draft: WorkspaceDraft { scope.newWorkspace }
    private var store: WorkspaceStore { scope.workspaces }

    private var agentChoice: (options: CloudAgentOptions, choice: AgentChoice)? {
        draft.agentChoice(in: store)
    }

    var body: some View {
        @Bindable var draft = draft
        VStack(alignment: .leading, spacing: 8) {
            if presentation == .page { Spacer(minLength: 0) }
            if let failure = draft.shownFailure {
                NoticeCapsule(icon: "lucide-triangle-alert", tone: Color("yellow-text")) { Text(failure.message) }
            }
            if draft.unsentWaits {
                Button("Open session") {
                    if let chat = draft.openUnsent(in: scope) { _ = opened(.chat(chat)) }
                }
                .buttonStyle(.glass).frame(minHeight: 44)
                .accessibilityIdentifier("open-unsent")
            }
            if let problem = voice.problem {
                VoiceProblemNotice(problem: problem) { voice.dismissProblem() }
            }
            if voice.active {
                VoiceBar(voice: voice, send: sendSpoken).transition(.opacity)
            } else {
                card
            }
        }
        .animation(.snappy(duration: 0.2), value: voice.active)
        // As on the board: the card floats 10pt from the screen's sides and 12pt above the keyboard. The sheet itself is
        // clear and already sits 8pt in from each side.
        .padding(.horizontal, presentation == .sheet ? 2 : 10).padding(.bottom, 12)
        .fixedSize(horizontal: false, vertical: presentation == .sheet)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
            if presentation == .sheet { fitted = height }
        }
        .frame(maxHeight: .infinity, alignment: presentation == .sheet ? .top : .bottom)
        .presentationDetents(detents)
        // The card is the glass, over the dimmed screen, as on the board.
        .presentationBackground(.clear)
        .navigationTitle("New Workspace")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            draft.presenting = screen
            draft.settleUnsent()
            // The board opens the sheet with the keyboard up, or listening when it came from a mic.
            if listening { Task { await voice.start() } } else if presentation == .sheet { focused = true }
        }
        .onDisappear {
            if draft.presenting == screen { draft.presenting = nil }
            keepSpoken()
        }
        // A workspace made while you waited here, after leaving its session's screen: that session opens.
        .onChange(of: draft.opened) { _, chat in
            guard let chat, draft.presenting == screen, !draft.pendingShown else { return }
            draft.opened = nil
            // It couldn't open in this screen's place: the way back to it shows here instead.
            if !opened(.chat(chat)) { draft.settleUnsent() }
        }
        .task {
            async let repositories: Void = store.loadRepositories()
            if let source = store.agentSource { await store.loadAgentOptions(source) }
            await repositories
        }
        .sheet(item: $sheet) { item in
            switch item {
            case .repositories:
                RepositoryPicker(store: store, selection: draft.repository) { draft.choose($0) }
            case .branches:
                if let repository = draft.repository {
                    BranchPicker(store: store, repository: repository, selection: $draft.branch)
                }
            case .agent:
                if let agentChoice {
                    AgentSheet(options: agentChoice.options, choice: agentChoice.choice, savedAgent: nil) { draft.picked = $0 }
                }
            }
        }
    }

    /// The sheet's one height once it is measured; a medium sheet until then.
    private var detents: Set<PresentationDetent> {
        guard let fitted else { return [.medium] }
        return [.height(fitted)]
    }

    /// The board's card: the chips, the words, and + with the agent, the mic and Send, on one glass with 30pt corners.
    private var card: some View {
        @Bindable var draft = draft
        return VStack(alignment: .leading, spacing: 0) {
            chips.disabled(draft.creating).padding(.horizontal, 11).padding(.top, 13)
            if !draft.attachments.isEmpty { AttachmentStrip(store: draft).disabled(draft.creating) }
            TextField("What do you want to work on?", text: $draft.text, axis: .vertical)
                .lineLimit(1...8)
                .focused($focused)
                .disabled(draft.creating)
                .padding(.horizontal, 16).padding(.bottom, 10)
                .accessibilityIdentifier("workspace-draft")
            HStack(alignment: .center, spacing: 0) {
                AttachmentAddMenu(composer: draft).disabled(draft.creating)
                agentChip.disabled(draft.creating)
                Spacer(minLength: 0)
                if !draft.creating { mic }
                if draft.creating {
                    ProgressView().frame(width: 44, height: 44).accessibilityLabel("Creating workspace")
                } else {
                    Button(action: create) { ComposerAction(kind: .send) }
                        .buttonStyle(.plain)
                        .disabled(!draft.canCreate)
                        .opacity(draft.canCreate ? 1 : 0.4)
                        .accessibilityLabel("Send")
                        .accessibilityIdentifier("create-workspace")
                }
            }
            .padding(.leading, 15).padding(.trailing, 11).padding(.bottom, 9)
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 30))
        .onChange(of: draft.text) { if !draft.attachments.isEmpty { draft.refit() } }
    }

    /// The tick: the words join anything already typed, and the workspace starts once it can.
    private func sendSpoken(_ words: String) {
        guard !words.isEmpty else { return }
        draft.text = VoiceText.join(draft.text, words)
        // A tick whose words land after the sheet closed leaves them in the draft rather than starting a workspace.
        if draft.canCreate, draft.presenting == screen, !voice.leftWhileFinishing { create() }
    }

    /// Words spoken before leaving the sheet are kept in the draft, never sent.
    private func keepSpoken() {
        guard let leaving = voice.leave() else { return }
        Task {
            let words = await leaving.value
            if !words.isEmpty { draft.text = VoiceText.join(draft.text, words) }
        }
    }

    /// The board's quiet mic: the glyph alone beside Send, in a 44pt target.
    private var mic: some View {
        Button { focused = false; Task { await voice.start() } } label: {
            Image("lucide-mic").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                .accessibilityHidden(true)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(draft.creating)
        .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
    }

    private var chips: some View {
        // One row, as on the board; at the accessibility sizes the chips stack so each can grow and wrap.
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 3))
        return layout { chipContent(draft.repository) }
            .buttonStyle(.plain)
    }

    /// A chip, as on the board: icon, value and a small quiet chevron, the value in ink for the repository and quieter
    /// for the branch.
    private func chip<Icon: View>(_ text: String, tone: Color = ZerosColor.ink, @ViewBuilder icon: () -> Icon) -> some View {
        HStack(spacing: 6) {
            icon()
            // Wraps rather than truncates: the accessibility audit counts a truncated chip as clipped text.
            Text(verbatim: text).font(.subheadline).foregroundStyle(tone)
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.quiet).accessibilityHidden(true)
        }
        .padding(.horizontal, 6).frame(minHeight: 44).contentShape(.rect)
    }

    /// "Claude · Opus 5.5", as on the board: the agent's short name and its model.
    @ViewBuilder private var agentChip: some View {
        if let agentChoice {
            let agent = agentChoice.options.agent(agentChoice.choice.agent)?.name ?? ""
            let label = agentChoice.options.model(agentChoice.choice)?.label ?? AgentNames.model(id: agentChoice.choice.model)
            let model = AgentNames.model(label, agentName: agent)
            Button { sheet = .agent } label: {
                chip(AgentNames.chip(agentName: agent, modelLabel: label), tone: ZerosColor.secondary) {
                    Image("lucide-sparkle").font(.caption).foregroundStyle(Color("orange-text"))
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Agent and model, \(agent), \(model)"))
            .accessibilityIdentifier("agent-chip")
        }
    }

    @ViewBuilder private func chipContent(_ repository: RepositoryChoice?) -> some View {
        Button { sheet = .repositories } label: {
            chip(repository?.repository.repositoryName ?? String(localized: "Choose repository")) {
                if let repository { RepositoryLogo(repository: repository.repository, side: 16) }
                else { Image("lucide-folder").font(.caption).foregroundStyle(ZerosColor.secondary) }
            }
        }
        .accessibilityLabel(Text("Repository, \(repository?.repository ?? String(localized: "none"))"))
        .accessibilityIdentifier("repository-chip")
        if let repository {
            let branch = draft.branch ?? repository.defaultBranch ?? String(localized: "Default branch")
            Button { sheet = .branches } label: {
                chip(branch, tone: ZerosColor.secondary) {
                    Image("lucide-git-branch").font(.caption).foregroundStyle(ZerosColor.quiet)
                }
            }
            .accessibilityLabel(Text("Base branch, \(branch)"))
            .accessibilityIdentifier("branch-chip")
        }
        // Where it runs: iOS starts cloud workspaces only, so the board's third chip only says so, quietest of the three.
        HStack(spacing: 6) {
            Image("lucide-cloud").font(.caption).foregroundStyle(ZerosColor.quiet)
            Text("Cloud").font(.subheadline).foregroundStyle(ZerosColor.quiet)
        }
        .padding(.horizontal, 6).frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Runs in the cloud")
    }

    /// Opens the new workspace's session at once, with the message waiting in its card (Decision 8).
    private func create() {
        focused = false
        // Marked as shown before its screen appears, so a try that ends at once still waits for it.
        draft.pendingShown = true
        // The waiting screen's "From main · Cloud · Claude Code" names the agent in full, as the start of a session does.
        let agentName = agentChoice.flatMap { choice in
            choice.options.agent(choice.choice.agent).map { AgentNames.product(agentID: $0.id, name: $0.name) }
        }
        guard draft.send(in: scope, agentName: agentName) else {
            draft.pendingShown = false
            return
        }
        guard !opened(.creating(scope.key)) else { return }
        draft.pendingShown = false
        draft.leftPending()
    }
}

private struct RepositoryPicker: View {
    let store: WorkspaceStore
    let selection: RepositoryChoice?
    let choose: (RepositoryChoice) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    var body: some View {
        NavigationStack {
            List {
                if store.repositories.failed {
                    Button("Couldn’t load repositories. Try again") { Task { await store.loadRepositories() } }
                }
                switch store.repositories.value {
                case .listing(let listing):
                    if let rows = listing.repositories {
                        let matches = rows.filter { search.isEmpty || $0.repository.localizedStandardContains(search) }
                        // Recent first, as on the board: the repositories of the latest workspaces, newest first.
                        let recent = search.isEmpty ? Self.recent(matches, used: store.usedRepositories) : []
                        let rest = matches.filter { row in !recent.contains { $0.id == row.id } }
                        if !recent.isEmpty {
                            Section {
                                ForEach(recent) { repositoryRow($0, last: $0.id == recent.last?.id) }
                            } header: { PickerHeader(title: "Recent", first: true) }
                        }
                        Section {
                            ForEach(rest) { repositoryRow($0, last: $0.id == rest.last?.id) }
                        } header: {
                            if !recent.isEmpty && !rest.isEmpty { PickerHeader(title: "All") }
                        }
                        if rows.isEmpty { Text("No repositories on the Cloud Computer yet. Add them in Zeros on your Mac.") }
                        else if matches.isEmpty { ContentUnavailableView.search(text: search) }
                    } else {
                        Text("Build the Cloud Computer in Zeros on your Mac first.")
                    }
                case .rebuildRequired: Text("The Cloud Computer needs a rebuild in Zeros on your Mac.")
                case .preparing: Text("The Cloud Computer is preparing. Try again in a minute.")
                case nil:
                    if !store.repositories.failed { ProgressView("Loading repositories") }
                }
            }
            .pickerSheet("Repository", search: $search, prompt: "Repositories…") { dismiss() }
        }
        .task { await store.loadRepositories() }
    }

    /// Up to three repositories of the latest workspaces, newest first.
    private static func recent(_ rows: [RepositoryChoice], used: [String]) -> [RepositoryChoice] {
        var found: [RepositoryChoice] = []
        for name in used where found.count < 3 {
            if let row = rows.first(where: { $0.repository == name }) { found.append(row) }
        }
        return found
    }

    /// The repository's logo, its short name and its full name, as on the board: a 52pt row with a hairline between rows.
    private func repositoryRow(_ row: RepositoryChoice, last: Bool) -> some View {
        let selected = selection?.id == row.id
        return Button {
            choose(row)
            dismiss()
        } label: {
            HStack(spacing: 14) {
                RepositoryLogo(repository: row.repository, side: 24)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: row.repository.repositoryName).foregroundStyle(ZerosColor.ink)
                    Text(verbatim: row.repository).boardFont(14).foregroundStyle(ZerosColor.quiet)
                }
                Spacer()
                PickerCheck(selected: selected)
            }
            .frame(minHeight: 40)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("repo-" + row.repository)
        .boardRow(last: last, vertical: 6)
    }
}

private struct BranchPicker: View {
    let store: WorkspaceStore
    let repository: RepositoryChoice
    @Binding var selection: String?
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    var body: some View {
        let resource = store.branches(repository.repository)
        NavigationStack {
            List {
                if resource?.failed == true {
                    Button("Couldn’t load branches. Try again") {
                        Task { await store.loadBranches(repository.repository, again: true) }
                    }
                }
                if let branches = resource?.value {
                    let matches = branches.filter { search.isEmpty || $0.name.localizedStandardContains(search) }
                    Section {
                        ForEach(matches, id: \.name) { branch in
                            // Unpicked, the server starts from the branch the Cloud Computer installed.
                            let chosen = selection.map { $0 == branch.name } ?? (branch.name == repository.defaultBranch)
                            Button {
                                selection = branch.name
                                dismiss()
                            } label: {
                                // As on the board: the branch glyph, the name in mono, "Default" under it.
                                HStack(spacing: 16) {
                                    Image("lucide-git-branch").font(.subheadline).foregroundStyle(ZerosColor.quiet)
                                        .accessibilityHidden(true)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(verbatim: branch.name).font(.subheadline.monospaced()).foregroundStyle(ZerosColor.ink)
                                        if branch.isDefault {
                                            Text("Default").boardFont(14).foregroundStyle(ZerosColor.quiet)
                                        }
                                    }
                                    Spacer()
                                    PickerCheck(selected: chosen)
                                }
                                .frame(minHeight: 40)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(chosen ? .isSelected : [])
                            .accessibilityIdentifier("branch-" + branch.name)
                            .boardRow(last: branch.name == matches.last?.name, vertical: 6)
                        }
                    } footer: {
                        if !matches.isEmpty {
                            Text("The agent works on a new branch from this one.").font(.footnote).foregroundStyle(ZerosColor.quiet)
                                .padding(.horizontal, 20).padding(.vertical, 14)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .listRowInsets(EdgeInsets())
                        }
                    }
                    if matches.isEmpty && !search.isEmpty { ContentUnavailableView.search(text: search) }
                } else if resource?.failed != true {
                    ProgressView("Loading branches")
                }
            }
            .pickerSheet("Base branch", search: $search, prompt: "Branches…") { dismiss() }
        }
        // A shorter sheet, as on the board; it still opens fully for a long list.
        .presentationDetents([.fraction(0.75), .large])
        .task { await store.loadBranches(repository.repository) }
    }
}

/// A picker's group title, as on the board: quiet 15pt text close above its rows, with more room above a later group.
struct PickerHeader: View {
    let title: LocalizedStringKey
    var first = false

    var body: some View {
        BoardSectionTitle(title: title, top: first ? 4 : 16, bottom: 2)
    }
}

/// The tick on the chosen row.
struct PickerCheck: View {
    let selected: Bool

    var body: some View {
        // Ink, not secondary: the check's thin strokes in secondary fall under the contrast audit's bar.
        if selected { Image("lucide-check").font(.subheadline).foregroundStyle(ZerosColor.ink).accessibilityHidden(true) }
    }
}

extension View {
    /// The board's picker sheets: plain rows on the canvas, an inline title, a glass × on the left and,
    /// when there is something to search, the search field at the top.
    func pickerSheet(_ title: LocalizedStringKey, search: Binding<String>? = nil, prompt: LocalizedStringKey = "",
                     close: @escaping () -> Void) -> some View {
        Group {
            if let search {
                self.searchable(text: search, placement: .navigationBarDrawer(displayMode: .always), prompt: Text(prompt))
            } else {
                self
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button(role: .close, action: close) } }
    }
}
