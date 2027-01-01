import Observation
import SwiftUI
import ZerosCore

/// Something a session opens over itself or pushes: a group of steps, a helper, a list of chats. The part that opens it
/// brings its own view, so parts don't share one list of screens.
struct SessionDestination: Identifiable, Hashable {
    let id: String
    let content: @MainActor () -> AnyView

    static func == (left: Self, right: Self) -> Bool { left.id == right.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// A message whose words are back in the field.
struct SessionEditing: Equatable {
    enum Message: Equatable {
        /// The agent has it: sending again starts from there.
        case sent(id: String)
        /// It still waits, and keeps its place.
        case queued(id: String)
    }

    let message: Message
    var choice: AgentChoice?
    var picked = false
}

/// What the parts of one open session share. Each part reads the store by itself; only what two parts need stands here.
@MainActor @Observable
final class SessionModel {
    let store: ChatStore
    let openedAfterSend: Bool
    let scope: OrganizationStores
    @ObservationIgnored private let select: (ChatCacheKey) -> Void
    @ObservationIgnored let showStatus: () -> Void

    /// The chat as it is shown, and the workspace's background tasks.
    let chat = SessionChat()
    /// The pictures and files of the workspace.
    @ObservationIgnored lazy var files = SessionFiles.shared(by: self)

    /// The message field has the keyboard.
    var fieldFocused = false { didSet { if fieldFocused { showsCards = false } } }
    let field = SessionField()
    var dictating: Bool { field.voice.active }
    private(set) var editing: SessionEditing? {
        get { store.editing }
        set { store.editing = newValue }
    }
    /// A picture or file is being dragged over the chat.
    var dropping: Bool { field.hover != nil }
    /// The chat shows its newest message.
    var atEnd = true
    var unseen = false
    var jumpToEnd = 0

    /// A running line can leave after its replacement has already appeared.
    private var visibleMarks: Set<UUID> = []
    var liveVisible: Bool { !visibleMarks.isEmpty }

    // When the running line scrolls away, its mark moves to the title.
    var movesChatLoader: Bool { !liveVisible && status(of: key.chatID) != .working }
    var movesQueueLoader: Bool { movesChatLoader && !store.transcript.loading }

    func liveLine(_ id: UUID, visible: Bool) {
        if visible { visibleMarks.insert(id) }
        else { visibleMarks.remove(id) }
    }

    /// The id of a message the chat should go to. The timeline clears it once it is there.
    var jumpTarget: String? {
        didSet { if jumpTarget == nil { quotePreview = nil } }
    }
    @ObservationIgnored private var quotePreview: String?

    @ObservationIgnored var pillReturn: (text: ComposerText, selection: NSRange, editing: SessionEditing?)?
    var sheet: SessionDestination? {
        didSet { if sheet != nil { pillReturn = nil } }
    }
    var showsNewChat = false
    var afterChats = false
    var newContext: NewChatContext?
    var startingPlan = false
    var pushed: SessionDestination?
    /// Pictures over the whole screen.
    var cover: SessionPictureShow?
    /// A second sheet over the first, such as a file opened from a group's steps.
    var over: SessionDestination?

    /// A small card asked for its whole self: your words stay in the field, and the cards are whole until you write on.
    private var showsCards = false
    /// The cards above the field, and what their buttons do.
    @ObservationIgnored private(set) lazy var desk: SessionDesk = {
        store.screen = self
        return SessionDesk(self)
    }()

    private(set) var said: SessionNotice?
    @ObservationIgnored private var saying: Task<Void, Never>?

    init(store: ChatStore, scope: OrganizationStores, showStatus: @escaping () -> Void = {},
         select: @escaping (ChatCacheKey) -> Void = { _ in }) {
        self.store = store
        openedAfterSend = store.openingAfterSend
        self.scope = scope
        self.showStatus = showStatus
        self.select = select
    }

    var key: ChatCacheKey { store.key }
    var workspaces: WorkspaceStore { scope.workspaces }
    var workspace: ChatCacheKey.Workspace { store.key.workspace }
    /// Asks the running workspace over its live connection: files, diffs, skills. A sleeping one is never woken.
    var requests: any WorkspaceRequests { bridge }
    /// The same connection, for frames that aren't operations and for the workspace's news.
    var bridge: WorkspaceBridge { scope.chats.bridges[workspace] }
    var row: CloudWorkspaceDocument? { workspaces.document(workspace) }
    var page: TranscriptPage? { store.transcript.value }

    var isArchived: Bool { row?.archivedAt != nil }
    var isAsleep: Bool { row?.state == .known(.stopped) }
    /// You may read here and not write.
    var isViewOnly: Bool { scope.isViewOnly(workspace) }
    /// The organization turned Cloud workspaces off. What is there can still be read.
    var isCloudOff: Bool { scope.isCloudOff }
    /// Whether there is a message field. An archived workspace, a closed chat and one you may only read have none, and
    /// questions there show without buttons.
    var canWrite: Bool { scope.mayWrite(in: workspace) && !isClosed }

    /// The agent works on this chat, or your message is on its way to it.
    var isWorking: Bool { store.sender.atWork }
    var animatesDock: Bool {
        !store.sender.canStop && chat.page?.live == nil && !store.transcript.loading
    }

    /// The cards above the field fold while this is true.
    var isWriting: Bool {
        fieldFocused || field.showsPhotos || field.voice.active || !showsCards && !composer.isEmpty
    }

    /// The agent to listen to for live questions, while a turn runs or the chat ends in one.
    var listensTo: String? { desk.listening }

    /// Shows the cards whole while words stay in the field.
    func showCards() {
        fieldFocused = false
        showsCards = true
    }

    // MARK: The message field

    /// The message you are writing here.
    var composer: ComposerModel { store.composer }

    /// Puts words and files back into the field, before what is written there.
    func restore(_ text: String, _ attachments: [PromptAttachment] = []) { composer.restore(text, attachments) }

    /// Puts a waiting message into the field with its pills and files. What stands there comes back afterwards.
    func edit(queued id: String, _ request: CloudPromptRequest) {
        let choice = AgentChoice(agent: request.agentId.rawValue, model: request.model ?? "", effort: request.effort, speed: request.speed,
                                 permissionMode: request.permissionMode?.rawValue ?? "")
        editing = SessionEditing(message: .queued(id: id), choice: choice)
        fieldFocused = true
        if let upload = store.sender.queue.entries.first(where: { $0.id == id })?.upload {
            composer.editingUpload(upload)
        } else {
            Task { await composer.beginEditing(request) }
        }
    }

    func pickForEdit(_ choice: AgentChoice) {
        editing?.choice = choice
        editing?.picked = true
        desk.blockedEdit = nil
    }

    func edit(_ message: SessionEditing.Message, text: String) {
        editing = SessionEditing(message: message, choice: agentMenu?.now)
        composer.beginEditing(text)
        fieldFocused = true
    }

    /// The message was changed, or it stays as it was.
    func endEditing(keepingChanges: Bool = false) {
        guard editing != nil else { return }
        editing = nil
        desk.blockedEdit = nil
        composer.endEditing(keepingChanges: keepingChanges)
    }

    // MARK: Moving

    func open(chat: ChatCacheKey) { select(chat) }

    func jump(to message: String) {
        quotePreview = nil
        jumpTarget = message
    }

    func openTile(_ id: String) {
        let item = composer.items.first(where: { $0.id == id })
        if let item, item.review != nil { return openReview(item) }
        guard let answer = item?.quotedAnswer(in: key.chatID),
              SessionTimelineState.current(self) == .chat else {
            field.viewing = id
            return
        }
        field.isFull = false
        jump(to: answer)
        quotePreview = id
    }

    func missedJump() {
        if let quotePreview, composer.items.contains(where: { $0.id == quotePreview }) { field.viewing = quotePreview }
        jumpTarget = nil
    }

    // MARK: Over the chat

    func present<Content: View>(_ id: String, @ViewBuilder _ content: @escaping @MainActor () -> Content) {
        sheet = SessionDestination(id: id) { AnyView(content()) }
    }

    func push<Content: View>(_ id: String, @ViewBuilder _ content: @escaping @MainActor () -> Content) {
        pushed = SessionDestination(id: id) { AnyView(content()) }
    }

    /// Shows a short notice under the title, long enough to read it and to reach its button. A newer one takes its place.
    func say(_ notice: SessionNotice, for time: Duration? = nil) {
        saying?.cancel()
        said = notice
        AccessibilityNotification.Announcement(notice.spoken).post()
        saying = Task { [weak self] in
            let duration = time ?? .seconds(notice.action == nil ? 3 : 6)
            do { try await Task.sleep(for: SessionNotice.duration(duration)) } catch { return }
            guard let self, self.said?.id == notice.id else { return }
            self.said = nil
        }
    }

    func dismissSaid() {
        saying?.cancel()
        said = nil
    }

    /// The one notice under the title: what just happened, else how the chat stands.
    var notice: SessionNotice? { said ?? SessionNotices.current(self) }
}

/// What you may do in a workspace, also before one of its chats is open.
extension OrganizationStores {
    var isCloudOff: Bool { organization()?.workspaceCapabilities.cloud == false }

    func isViewOnly(_ workspace: ChatCacheKey.Workspace) -> Bool {
        guard let row = workspaces.document(workspace) else { return false }
        return organization()?.viewOnly == true || !row.access(for: workspace.account.accountID).allowsExecution
    }

    func mayWrite(in workspace: ChatCacheKey.Workspace) -> Bool {
        guard let organization = organization(), organization.workspaceCapabilities.cloud, !organization.viewOnly else { return false }
        return workspaces.canStartSession(in: workspace)
    }
}
