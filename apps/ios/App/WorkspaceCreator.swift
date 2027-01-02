import SwiftUI
import ZerosCore

/// Why a new workspace wasn't made, or its first message wasn't sent.
nonisolated enum CreateFailure: Equatable {
    /// The server refused the request as it stands, with its code.
    case refused(String)
    /// No answer, or a passing failure. Trying again reuses the same create, so nothing is made twice.
    case unreachable
    case uncertain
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
        case .uncertain: return "Not sure if it was made"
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
        case "cloud_computer_changed": return "The Cloud Computer changed. Try again."
        case "cloud_computer_build_required", "cloud_computer_rebuild_required":
            return "Build the Cloud Computer in Zeros on your Mac first."
        case "cloud_computer_preparing": return "The Cloud Computer is preparing. Try again in a minute."
        case "cloud_computer_preparation_failed": return "The Cloud Computer couldn’t be prepared. Zeros tries again automatically."
        case "cloud_unavailable": return "Cloud workspaces aren’t available for this organization."
        case "pro_required": return "New workspaces need Pro."
        case "repository_branch_not_found": return "That branch no longer exists. Pick another."
        case "repository_branch_required": return "Pick a branch for this repository."
        default:
            if code.hasPrefix("github_") || code == "cloud_source_review_required" || code == "cloud_source_access_denied" {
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
    var sharedFiles: [ComposerItem] = []
    var names: [String] { attachments.map(\.name) + sharedFiles.map(\.name) }

    var waitingWords: String { text.isEmpty ? names.formatted(.list(type: .and)) : text }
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
    var project: CloudProject?
    var starts: [NewSessionStartSelection] = []
    var checking = false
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
    let projects: NewSessionProjects
    private(set) var repository: RepositoryChoice?
    private var repositoryID: String?
    var draftOwner: OrganizationKey? { owner }
    private(set) var start: NewSessionStart?
    private var otherStarts: [NewSessionStart] = []

    func pickStart(_ next: NewSessionStart, in scope: OrganizationStores) {
        guard valid, pending == nil, scope.newWorkspace === self, scope.canEditWorkspaceDraft,
              projects.rows == nil, let repository, next.scope == repository.startScope(scope.key) else { return }
        if start?.missingBranch != nil { failure = nil }
        start = next
        branch = next.pullNumber == nil ? next.branch : nil
    }

    var legacyName: String? { repositoryID }
    private(set) var legacyProjectID: String?
    var branch: String? { didSet { changed() } }
    // UIKit reports words and selection in the same turn. Both belong to the live field,
    // including when a save or the initial read finishes between keystrokes.
    @ObservationIgnored private var editorRevision = 0
    var selection = NSRange() {
        didSet { if selection != oldValue { editorRevision += 1 } }
    }
    var fieldText = ComposerText() {
        didSet {
            guard fieldText != oldValue else { return }
            editorRevision += 1
            if !applying { projects.editedWords() }
            editedText = true
            changed()
        }
    }
    var text: String {
        get { fieldText.string }
        set { fieldText = ComposerText(newValue) }
    }
    var attachments: [DraftAttachment] = [] { didSet { changed() } }
    var picked: AgentChoice? { didSet { changed() } }
    var correctionSource: ChatCacheKey.Workspace? {
        guard let id = receipt?.correctionWorkspaceID else { return nil }
        return owner?.workspace(id)
    }
    private(set) var returnToField = 0
    private(set) var loadedDraft = false
    var storageProblem = false
    @ObservationIgnored private var editedText = false
    @ObservationIgnored private var applying = false
    @ObservationIgnored private let persistence: NewSessionPersistence?
    @ObservationIgnored private var returned: [PendingMessage] = []
    @ObservationIgnored private var transferring: [PendingMessage] = []
    @ObservationIgnored private var destination: ChatCacheKey?
    @ObservationIgnored private var completedReceipt: String?
    /// Why the last workspace wasn't made, shown in this composer once its session's screen has gone.
    var failure: CreateFailure?
    /// The workspace on its way, shown as its session (Decision 8).
    private(set) var pending: PendingWorkspace? { didSet { changed() } }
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
    private(set) var unsent: [(chat: ChatCacheKey, store: ChatStore, closedPull: Int?)] = []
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
    @ObservationIgnored private weak var handoffScope: OrganizationStores?
    private var intent = CloudCreateIntent()
    /// Whether `intent` holds what was saved for this organization yet.
    private var restored = false
    private var receipt: NewSessionProjectReceipt?
    fileprivate var receiptKey: String? { receipt?.intent.key }
    private var originals: [PendingMessage] = []
    private(set) var pullUnconfirmed = false
    var confirmedWorkspace: Bool { receipt?.workspace != nil }
    var canCheckPullDraft: Bool { confirmedWorkspace && interrupted?.sourceBranch != nil }
    var targetIssue: NewSessionStartSelection? {
        guard let issue = receipt?.targetIssue,
              let observed = receipt?.targets?[issue.scope.repository]?.observed else { return receipt?.targetIssue }
        return .init(start: issue.start.merging(into: observed), defaultBranch: issue.defaultBranch)
    }

    func startNotice(in store: WorkspaceStore) -> NewSessionStartNotice? {
        guard valid, store.owner == owner, !storageProblem, failure != .notSaved else { return nil }
        if let receipt {
            let number = receipt.starts?.first?.start.pullNumber
            if let number, pullUnconfirmed { return .unchecked(number) }
            if let number, receipt.keepingDraft == true, receipt.workspace != nil { return .kept(number) }
            if let issue = receipt.targetIssue {
                return .target((receipt.starts?.count ?? 0) > 1 ? issue.scope.repository.repositoryName : nil)
            }
            if let number, correctionSource == nil { return .unchecked(number) }
            return nil
        }
        if let number = unsent.last(where: { $0.chat != opening && Self.shows($0.store) })?.closedPull {
            return .kept(number)
        }
        guard selections.count == 1, let item = selections.first, let number = item.start.pullNumber,
              item.start.missingBranch == nil, let lists = store.starts[item.scope] else { return nil }
        if lists.denied || lists.pulls.missed { return .unchecked(number) }
        guard let pulls = lists.pulls.value, !lists.pulls.loading,
              item.start.plan(in: item.scope, allowPullRequests: true, pulls: pulls) == nil else { return nil }
        return pulls.confirmsAbsence(of: number) ? .closed(number) : .unchecked(number)
    }

    /// Open is never a create retry. The durable no-send decision must precede the tap.
    func openKeptPull(in scope: OrganizationStores) async -> ChatCacheKey? {
        guard valid, scope.newWorkspace === self, scope.canStartWorkspace, pending == nil,
              case .kept = startNotice(in: scope.workspaces) else { return nil }
        if let receipt {
            guard receipt.keepingDraft == true, let workspace = receipt.workspace,
                  receipt.intent.request?.sourceBranch != nil, checkReceipt(in: scope),
                  let chat = await attempt?.value, valid, chat.workspace == workspace,
                  scope.mayWrite(in: workspace), openUnsent(in: scope) == chat else { return nil }
            return chat
        }
        guard let kept = unsent.last(where: { $0.chat != opening && Self.shows($0.store) }),
              kept.closedPull != nil, scope.mayWrite(in: kept.chat.workspace),
              scope.chats.store(for: kept.chat) === kept.store else { return nil }
        return kept.chat
    }

    func replaceTarget(_ pick: NewSessionStart, in scope: OrganizationStores) {
        guard valid, scope.newWorkspace === self, scope.canStartWorkspace, pending == nil,
              let workspace = receipt?.workspace, scope.authorizes(.workspace(workspace)),
              scope.workspaces.document(workspace) == nil || scope.mayWrite(in: workspace),
              pick.scope == targetIssue?.scope, let next = pick.destination, pick.scope.accepts(next),
              next != receipt?.intent.request?.sourceBranch else { return }
        if let old = receipt?.targets?[pick.scope.repository] {
            guard let corrected = old.corrected(to: next) else { return }
            receipt?.targets?[pick.scope.repository] = corrected
        }
        if receipt?.replacements == nil { receipt?.replacements = [:] }
        receipt?.replacements?[pick.scope.repository] = next
        receipt?.targetIssue = nil
        changed()
    }

    var interrupted: CloudWorkspaceCreateRequest? { receipt?.intent.request }
    var interruptedName: String {
        if let name = receipt?.project?.name { return name }
        if let project = projects.rows?.first(where: { receipt?.matches($0) == true }) { return project.name }
        return interrupted?.repository ?? ""
    }
    private var valid = true
    private let journal: (any CreateJournal)?
    private let owner: OrganizationKey?
    private let uuid: () -> UUID

    init(journal: (any CreateJournal)? = nil, owner: OrganizationKey? = nil, writes: NewSessionWrites = NewSessionWrites(),
         uuid: @escaping () -> UUID = UUID.init) {
        projects = NewSessionProjects(owner: owner, journal: journal as? any SavedReadJournal, saves: writes.projectWrites)
        self.journal = journal
        self.owner = owner
        self.uuid = uuid
        if let cache = journal as? any AppCache, let owner {
            persistence = NewSessionPersistence(disk: NewSessionStorage(cache: cache, owner: owner), writes: writes)
        } else {
            persistence = nil
            loadedDraft = true
        }
    }

    func openEntry(_ target: SessionEntry?, in scope: OrganizationStores) {
        guard valid, scope.newWorkspace === self, scope.key == owner else { return }
        projects.leaveEntry()
        guard pending == nil, interrupted == nil else { return }
        persistence?.preserveWordsOnRestore()
        if let target { projects.openEntry(target) }
        loadDraft()
    }

    func applyEntry(_ entry: SessionEntry, repository choice: RepositoryChoice?, edited: Bool) -> NewSessionProjects.EntryNotice? {
        applying = true
        defer {
            applying = false
            changed()
        }
        failure = nil
        if let choice {
            choose(choice)
        } else {
            repository = nil
            repositoryID = nil
            legacyProjectID = nil
            start = nil
            branch = nil
        }
        guard case .link(let link) = entry else { return nil }
        if let choice, let owner {
            start = NewSessionStart(scope: choice.startScope(owner), selected: link.branch)
            branch = link.branch
        }
        guard text.isEmpty else { return .kept }
        guard !edited, let prompt = link.prompt else { return nil }
        text = prompt
        selection = NSRange(location: prompt.utf16.count, length: 0)
        return .review
    }

    func loadDraft() {
        guard valid, !loadedDraft else { return }
        persistence?.load(self)
    }

    func recordStop(_ item: WorkspaceStart) throws {
        guard let persistence, valid, starts.contains(where: { $0 === item }) else { throw SendError.notSaved }
        var next = snapshot
        next.stopID = UUID()
        try persistence.recordStop(next)
        stopID = next.stopID
        changed()
    }

    func retrySaving() {
        if loadedDraft { changed() } else { loadDraft() }
    }

    func settled() async {
        await persistence?.settled()
        await projects.settled()
    }

    func restoreSession(_ saved: NewSessionSnapshot?) {
        guard valid else { return }
        applying = true
        if let saved {
            sharedReceipts = saved.sharedReceipts
            starts = saved.starts.compactMap { WorkspaceStart(saved: $0, home: self) }
            completedReceipt = saved.completedReceipt
            stopID = saved.stopID
            abandoned = saved.abandoned ?? []
            returnedFailure = saved.returnedFailure
            if let returnedFailure {
                failure = .refused(returnedFailure)
                // Older journals only distinguished the tail from the sent prompts.
                returnedDraft = saved.returnedDraft ?? .init(text: ComposerText(saved.text), tiles: saved.attachments.map {
                    .init(id: $0.id, name: $0.name)
                })
            }
            let inFlight = Set(pending?.messages.map(\.id) ?? [])
            returned = saved.waiting.filter { !inFlight.contains($0.id) }
            if let attempt = saved.attempt, attempt.intent.request?.organizationId == owner?.organizationID,
               attempt.intent.key != nil {
                receipt = attempt
                intent = attempt.intent
                restored = true
                originals = returned
                if !saved.text.isEmpty || !saved.attachments.isEmpty { returned = [] }
            }
            let current = text
            text = (returned.map(\.text) + [saved.text]).filter { !$0.isEmpty }.joined(separator: "\n\n")
            if current.isEmpty || text.hasSuffix(current) {
                let prefix = text.utf16.count - current.utf16.count
                selection.location = min(selection.location, current.utf16.count) + prefix
            }
            repositoryID = saved.repository
            legacyProjectID = saved.legacyProjectID
            start = saved.start
            otherStarts = saved.otherStarts ?? []
            branch = saved.branch
            picked = saved.choice
            attachments = []
            restore(returned.flatMap(\.attachments))
            attachments += saved.attachments
            refit()
        }
        loadedDraft = true
        storageProblem = false
        applying = false
    }

    /// Keep the original prompts distinct from text typed under the card, including across a second launch.
    private func parts() -> (messages: [PendingMessage], tail: String, files: [DraftAttachment]) {
        if receipt != nil && pending == nil {
            let ids = Set(returned.flatMap { $0.attachments.map(\.id) })
            let words = returned.map(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n")
            let tail = text == words ? "" : text
            return (originals, tail, attachments.filter { !ids.contains($0.id) })
        }
        guard !returned.isEmpty else { return ([], text, attachments) }
        let words = returned.map(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n")
        let ids = Set(returned.flatMap { $0.attachments.map(\.id) })
        let present = Set(attachments.compactMap { $0.ready?.id })
        let prior = returnedDraft?.text.string ?? ""
        let boundary = prior.isEmpty ? nil : text.range(of: "\n\n" + prior, options: .backwards)?.lowerBound
        // A previous save may already have folded the follow-up into an edited
        // prompt. Split it back out before treating that prompt as unchanged.
        let folded = returned.count == 1 && boundary != nil && words.contains("\n\n" + prior)
        if !folded, ids.isSubset(of: present), words.isEmpty || text == words || text.hasPrefix(words + "\n\n") {
            let tail = words.isEmpty ? text : String(text.dropFirst(words.count + 2))
            return (returned, tail, attachments.filter { !ids.contains($0.id) })
        }
        // An explicit edit to the interrupted request replaces its contents under its original identity.
        guard let first = returned.first, canQueue || returnedDraft != nil else { return ([], text, attachments) }
        let kept = Set(returnedDraft?.tiles.map(\.id) ?? [])
        // Keep the visible order on disk. Only Send separates newer edits
        // after the follow-up from the words that were already unsent.
        let head = boundary.map { String(text[..<$0]) } ?? text
        let tail = boundary.map { String(text[$0...].dropFirst(2)) } ?? ""
        let edited = PendingMessage(id: first.id, text: head,
                                    attachments: attachments.filter { !kept.contains($0.id) }.compactMap(\.ready))
        return ([edited], tail, attachments.filter { $0.ready == nil || kept.contains($0.id) })
    }

    // Send includes edits to the restored prompts. The draft already in the
    // field when creation failed stays unsent, including its private files.
    private func sendingParts() -> (messages: [PendingMessage], tail: String, files: [DraftAttachment]) {
        var content = parts()
        guard let original = returnedDraft, let last = content.messages.last else { return content }
        let kept = Set(original.tiles.map(\.id))
        let added = content.files.filter { !kept.contains($0.id) }.compactMap(\.ready)
        content.files.removeAll { !kept.contains($0.id) && $0.ready != nil }
        let prior = original.text.string
        var extra = content.tail
        var tail = ""
        if !prior.isEmpty, extra.hasPrefix(prior) {
            tail = prior
            extra.removeFirst(prior.count)
            if extra.hasPrefix("\n\n") { extra.removeFirst(2) }
        } else if !prior.isEmpty, let range = extra.range(of: "\n\n" + prior) {
            // New words can be inserted before the untouched follow-up.
            tail = prior
            extra.removeSubrange(range)
        }
        let words = [last.text, extra].filter { !$0.isEmpty }.joined(separator: "\n\n")
        content.messages[content.messages.count - 1] = PendingMessage(id: last.id, text: words, attachments: last.attachments + added)
        return (content.messages, tail, content.files)
    }

    private(set) var starts: [WorkspaceStart] = []
    private(set) var restarted: [String: String] = [:]
    var stopID: UUID?
    var abandoned = Set<String>()
    private(set) var returnedFailure: String?
    private var returnedDraft: WorkspaceProgress.DraftCopy?

    func changed() {
        guard valid, !applying, let persistence else { return }
        persistence.save(snapshot, editedText: editedText, draft: self)
    }

    private var snapshot: NewSessionSnapshot {
        let content = parts()
        return NewSessionSnapshot(text: content.tail, attachments: content.files, repository: repositoryID,
                                  branch: branch, start: start, otherStarts: otherStarts, choice: picked,
                                  waiting: transferring + (pending?.messages ?? []) + content.messages,
                                  destination: destination, receipt: destination == nil ? nil : intent.key,
                                  completedReceipt: completedReceipt, legacyProjectID: legacyProjectID, attempt: receipt,
                                  stopID: stopID, abandoned: abandoned.isEmpty ? nil : abandoned,
                                  returnedFailure: returnedFailure, returnedDraft: returnedDraft,
                                  starts: starts.map(\.snapshot), sharedReceipts: sharedReceipts)
    }

    /// A stored name is only a preference. Creation always needs the row returned for this organization.
    func reconcile(_ rows: [RepositoryChoice]) {
        guard valid, loadedDraft, pending == nil else { return }
        guard !rows.isEmpty else {
            repository = nil
            return
        }
        if let current = rows.first(where: { $0.id.caseInsensitiveCompare(repositoryID ?? "") == .orderedSame }) {
            if let owner, let start, start.scope != current.startScope(owner) {
                repository = nil
                return
            }
            repository = current
            legacyProjectID = current.projectId ?? legacyProjectID
        } else if start != nil || branch != nil {
            repository = nil
        } else if rows.count == 1 {
            choose(rows[0])
        } else {
            repository = nil
            repositoryID = nil
            branch = nil
        }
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
    var canCreate: Bool { canBegin && canQueue }

    var canBegin: Bool {
        let chosen = projects.rows == nil ? repository != nil : projects.selected != nil
        return chosen && !projects.awaitingChoice && !projects.blocked && projects.permits(picked) && pending == nil
    }

    func choose(_ choice: RepositoryChoice) {
        guard valid else { return }
        projects.explicitChoice()
        if let owner, repositoryID != choice.id || (start != nil && start?.scope != choice.startScope(owner)) {
            if let start {
                otherStarts.removeAll { $0.scope == start.scope }
                otherStarts.append(start)
            }
            start = otherStarts.first { $0.scope == choice.startScope(owner) }
            otherStarts.removeAll { $0.scope == choice.startScope(owner) }
            branch = start?.pullNumber == nil ? start?.branch : nil
            if failure == .refused("repository_branch_not_found") { failure = nil }
        }
        repositoryID = choice.id
        legacyProjectID = choice.projectId
        repository = choice
        changed()
    }

    /// What the new workspace is likely to offer, from one you made here; its own list decides once it exists.
    fileprivate func agentChoice(in store: WorkspaceStore) -> (options: CloudAgentOptions, choice: AgentChoice)? {
        let options: CloudAgentOptions
        if let source = correctionSource ?? store.agentSource, case .options(let current) = store.agentOptions(source)?.value {
            options = projects.agents.value?.options(using: current) ?? current
        } else if let connections = projects.agents.value {
            options = connections.options
        } else { return nil }
        guard let choice = options.requested(picked, keeping: nil) else { return nil }
        return (options, choice)
    }

    /// A replacement belongs to the committed workspace. The field may already be another draft.
    func correction(in store: WorkspaceStore) -> (options: CloudAgentOptions, choice: AgentChoice)? {
        guard let source = correctionSource, let choice = receipt?.choice,
              case .options(let list) = store.agentOptions(source)?.value, list.workspaceId == source.workspaceID else { return nil }
        return (projects.agents.value?.options(using: list) ?? list, choice)
    }

    private var showingOriginal: Bool {
        guard let receipt, !originals.isEmpty, returned == originals,
              text == originals.map(\.text).filter({ !$0.isEmpty }).joined(separator: "\n\n"),
              attachments.map(\.id) == originals.flatMap({ $0.attachments.map(\.id) }) else { return false }
        if let starts = receipt.starts { return starts == selections }
        if let project = projects.request { return project == receipt.intent.request }
        guard let request = receipt.intent.request, request.projectId == nil, let repository else { return false }
        return repository.repository.caseInsensitiveCompare(request.repository) == .orderedSame && branch == request.baseBranch
    }

    func canResumeCorrection(in store: WorkspaceStore) -> Bool {
        guard !storageProblem, showingOriginal, targetIssue == nil, !pullUnconfirmed, receipt?.keepingDraft != true,
              let (options, choice) = correction(in: store),
              let picked, options.requested(picked, keeping: nil) == choice else { return false }
        return options.missing(agent: choice.agent, model: choice.model) == nil
    }

    func replaceAgent(_ previous: AgentChoice, with replacement: AgentChoice, source: ChatCacheKey.Workspace?,
                      in scope: OrganizationStores) {
        guard valid, scope.newWorkspace === self, scope.canStartWorkspace, pending == nil,
              source == correctionSource else { return }
        let current = source == nil ? agentChoice(in: scope.workspaces) : correction(in: scope.workspaces)
        guard let (options, choice) = current, choice == previous,
              options.missing(agent: previous.agent, model: previous.model) != nil,
              options.missing(agent: replacement.agent, model: replacement.model) == nil,
              let next = options.requested(replacement, keeping: nil), let agent = options.agent(next.agent) else { return }
        guard source != nil else { picked = next; return }
        let updateField = showingOriginal && picked?.agent == previous.agent && picked?.model == previous.model
        receipt = receipt?.replacingAgent(with: next, name: AgentNames.product(agentID: next.agent, name: agent.name))
        if updateField { picked = next } else { changed() }
    }

    /// Sending opens the new workspace's session at once, as on the board (Decision 8): the message waits in its card
    /// while the workspace is made and the agent starts. False when nothing was sent.
    @discardableResult
    func send(in scope: OrganizationStores, agentName: String? = nil, checking: Bool = false) -> Bool {
        guard valid, scope.newWorkspace === self, scope.canStartWorkspace, pending == nil else { return false }
        if checking { return checkReceipt(in: scope) }
        guard canCreate else { return false }
        if correctionSource != nil {
            guard canResumeCorrection(in: scope.workspaces) else { return false }
            return checkReceipt(in: scope)
        }
        guard let request = startRequest(in: scope.workspaces, verify: false) else { return false }
        if let interrupted {
            guard interrupted == request, receipt?.starts == nil || receipt?.starts == selections,
                  parts().tail.isEmpty, parts().files.isEmpty, !originals.isEmpty,
                  picked == receipt?.choice else { return false }
            return checkReceipt(in: scope)
        }
        guard request.isValid else {
            failure = .refused("invalid_request")
            return false
        }
        failure = nil
        // Only this workspace's session may open the screens that wait for it.
        opened = nil
        opening = nil
        rounds += 1
        if let (options, choice) = agentChoice(in: scope.workspaces) {
            guard options.missing(agent: choice.agent, model: choice.model) == nil else { return false }
            picked = choice
        }
        let from = request.sourceBranch ?? request.baseBranch ?? projects.selected?.repositories.first?.defaultBranch ?? repository?.defaultBranch
        pending = PendingWorkspace(round: rounds, request: request, branch: from,
                                   agentName: agentName, agent: agentChoice(in: scope.workspaces)?.choice ?? picked,
                                   project: projects.selected, starts: selections)
        enqueue()
        retry(in: scope)
        return true
    }

    /// A receipt is authorized before project lookup on the server. Its messages and choices
    /// come from the saved attempt, even if another project is now selected or the list is empty.
    private func checkReceipt(in scope: OrganizationStores) -> Bool {
        guard let receipt, let request = receipt.intent.request, request.isValid,
              request.organizationId == scope.key.organizationID, receipt.intent == intent, intent.key != nil,
              receipt.workspace.map({ scope.key.workspace($0.workspaceID) == $0 }) ?? true,
              !storageProblem else { return false }
        // Keeping a closed pull's prompt as a local draft does not require an available model.
        if !canCheckPullDraft, let (options, choice) = correction(in: scope.workspaces),
           options.missing(agent: choice.agent, model: choice.model) != nil { return false }
        let later = parts()
        applying = true
        returned = []
        text = later.tail
        attachments = later.files
        failure = nil
        rounds += 1
        pending = PendingWorkspace(round: rounds, request: request, branch: receipt.branch,
                                   agentName: receipt.agentName, agent: receipt.choice, project: receipt.project,
                                   starts: receipt.starts ?? [], checking: true, messages: originals)
        applying = false
        changed()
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
        guard pending?.made == false, pending?.checking == false, canQueue else { return }
        enqueue()
        if !creating { retry(in: scope) }
    }

    /// Tries again with the same create, so a workspace the last try made isn't made twice.
    func retry(in scope: OrganizationStores) {
        guard valid, scope.newWorkspace === self, scope.canStartWorkspace,
              var next = pending, !next.running, !next.made, next.checking || !next.messages.isEmpty else { return }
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
        if !pending.made {
            if receipt != nil {
                if !pending.messages.isEmpty { originals = pending.messages }
                if text.isEmpty && attachments.isEmpty { giveBack(originals) }
            } else {
                giveBack(pending.messages)
            }
        }
        // A made workspace's card has no failure; words its session couldn't send say so here already.
        if let reason = pending.failure { failure = reason }
        self.pending = nil
        opened = nil
    }

    /// Messages that never reached a session go back into the composer, ahead of anything written there since.
    private func giveBack(_ messages: [PendingMessage]) {
        returned = messages
        let texts = messages.map(\.text).filter { !$0.isEmpty }
        if !texts.isEmpty { text = (texts + (text.isEmpty ? [] : [text])).joined(separator: "\n\n") }
        restore(messages.flatMap(\.attachments))
    }

    /// What the composer holds joins the waiting messages. One that doesn't fit stays for the next message, as in a
    /// chat; the rest went with it or can't go at all.
    private func enqueue() {
        let content = parts()
        returned = []
        pending?.messages += content.messages
        let files = content.files.compactMap(\.ready)
        if !content.tail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty {
            pending?.messages.append(PendingMessage(id: uuid().uuidString.lowercased(), text: content.tail, attachments: files))
        }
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

    private func refuseHandoff(scopeDenied: Bool = true) {
        pending?.messages.insert(contentsOf: transferring, at: 0)
        transferring = []
        destination = nil
        pending?.made = false
        if scopeDenied {
            fail(.refused("cloud_unavailable"))
        } else {
            pending?.running = false
            if !pendingShown { leftPending() }
        }
        if pendingShown { returnToField += 1 }
    }

    /// A request that provably did not leave, a definite refusal, or a confirmed receipt without waiting words.
    private func clearReceipt() async {
        receipt = nil
        originals = []
        intent.finish()
        if let journal, let owner {
            try? await journal.save(intent, account: owner.account, organizationID: owner.organizationID)
        }
    }

    /// Save the completion marker with the returned messages, or after a verified copy to
    /// the session. A cold launch then ignores even a create journal whose cleanup was interrupted.
    private func finishConfirmedReceipt(copied: Bool = false) async -> Bool {
        guard let key = intent.key, receipt?.intent.key == key, let messages = pending?.messages else { return false }
        let previous = completedReceipt
        completedReceipt = key
        destination = nil
        if copied { pending?.messages = [] }
        changed()
        await settled()
        guard valid else { return false }
        guard !storageProblem else {
            completedReceipt = previous
            pending?.messages = messages
            refuseHandoff(scopeDenied: false)
            failure = .notSaved
            return false
        }
        await clearReceipt()
        return valid
    }

    /// Only an explicit source rejection can release a create for editing. An incomplete list,
    /// a changed directory or a repository-access error cannot establish that the branch is gone.
    private func rejectBranch(repository slug: String?, name: String?, in scope: OrganizationStores) async -> Bool {
        guard let choices = receipt?.starts, let item = choices.first(where: {
            if let slug { return $0.scope.repository.caseInsensitiveCompare(slug) == .orderedSame }
            return choices.count == 1
        }), let missing = name ?? item.start.branch ?? item.defaultBranch, item.scope.accepts(missing) else { return false }
        let rejected = item.start.rejected(missing)
        let expected = item.start.branch ?? item.defaultBranch ?? receipt?.intent.request?.baseBranch
        guard expected == nil || expected == missing else { return false }
        if let source = receipt?.project, selections.contains(item) {
            projects.pickStart(rejected, in: source)
        } else if receipt?.project == nil, repository?.startScope(scope.key) == item.scope, selections.contains(item) {
            start = rejected
        }
        guard await finishConfirmedReceipt() else { return true }
        failure = .refused("repository_branch_not_found")
        refuseHandoff(scopeDenied: false)
        return true
    }

    private func sourceReady(_ workspace: ChatCacheKey.Workspace, in scope: OrganizationStores) async -> Bool {
        let end = ContinuousClock.now + .seconds(90)
        while valid, scope.canStartWorkspace, let row = scope.workspaces.document(workspace) {
            guard receipt?.workspace == workspace, row.id == workspace.workspaceID,
                  row.organizationId == workspace.organizationID, row.creatorUserId == workspace.account.accountID,
                  let request = receipt?.intent.request,
                  row.repository.caseInsensitiveCompare(request.repository) == .orderedSame else { break }
            // Only creating rows can resolve a pending source. A failed pending row never
            // reached a VM, including when the source check itself ended in an access denial.
            if row.state == .known(.failed), row.sourcePending == true {
                let code = row.errorCode ?? "cloud_unavailable"
                if code == "repository_branch_not_found",
                   await rejectBranch(repository: row.repository, name: row.sourceExisting == true ? row.branch : row.baseBranch,
                                      in: scope) { return false }
                guard await finishConfirmedReceipt() else { return false }
                failure = .refused(code)
                refuseHandoff(scopeDenied: false)
                return false
            }
            if row.sourcePending != true {
                if scope.mayWrite(in: workspace) { return true }
                break
            }
            guard row.state == .known(.creating), ContinuousClock.now < end,
                  (try? await Task.sleep(for: .seconds(1))) != nil, valid else { break }
            await scope.workspaces.refresh(workspace)
        }
        if valid { refuseHandoff(scopeDenied: false) }
        return false
    }

    /// Check again found the original workspace but no matching open pull. Keep a local
    /// draft there without posting, waking the worker or changing its checkout.
    private func keepPullDraft(in scope: OrganizationStores, workspace: ChatCacheKey.Workspace,
                               request: CloudWorkspaceCreateRequest, key: String) async -> ChatCacheKey? {
        func authorized() -> Bool {
            guard valid, !Task.isCancelled, scope.newWorkspace === self, scope.canStartWorkspace,
                  receipt?.intent.key == key, receipt?.workspace == workspace, scope.mayWrite(in: workspace),
                  let row = scope.workspaces.document(workspace) else { return false }
            return row.creatorUserId == workspace.account.accountID && row.organizationId == workspace.organizationID
                && row.id == workspace.workspaceID && row.repository.caseInsensitiveCompare(request.repository) == .orderedSame
                && (row.projectId == nil || row.projectId == request.projectId) && row.sourceExisting != false
                && row.state != .known(.deleted) && row.state != .known(.deleting)
        }
        guard let row = await scope.workspaces.creationDetail(workspace), authorized() else {
            if valid { pullUnconfirmed = true; refuseHandoff(scopeDenied: false) }
            return nil
        }
        if row.sourcePending == true {
            guard await sourceReady(workspace, in: scope) else { return nil }
        }
        guard authorized(), let messages = pending?.messages, !messages.isEmpty else {
            if valid { refuseHandoff(scopeDenied: false) }
            return nil
        }
        guard let chat = scope.workspaces.pullSession(in: workspace, reserved: receipt?.sessionID),
              let store = scope.chats.store(for: chat) else {
            refuseHandoff(scopeDenied: false)
            return nil
        }
        // Persist the destination and the no-send decision before writing any tiles. An
        // interrupted copy must resume here, even if the pull is subsequently reopened.
        receipt?.sessionID = chat.chatID
        receipt?.keepingDraft = true
        pending?.made = true
        await settled()
        let composer = store.composer
        let words = ComposerText(messages.map(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n"))
        let files = messages.flatMap(\.attachments)
        do {
            guard authorized(), !storageProblem else { throw SendError.notSaved }
            await composer.load()
            for file in files {
                guard authorized() else { throw SendError.notSaved }
                if !composer.items.contains(where: { $0.id == file.id && $0.file == file.id }) {
                    await composer.bring(file)
                }
            }
            guard authorized() else { throw SendError.notSaved }
            composer.returnWords(words)
            let tiles = files.map { DraftAttachment(id: $0.id, name: $0.name, state: .ready($0)) }
            try await verifyDraft(composer, tiles: tiles)
            for file in files { _ = try await composer.files.open(file.id, in: chat) }
            guard authorized(), composer.text.behind(words) != nil else { throw SendError.notSaved }
        } catch {
            if valid {
                refuseHandoff(scopeDenied: false)
                failure = .notSaved
            }
            return nil
        }
        let number = receipt?.starts?.first?.start.pullNumber
        guard await finishConfirmedReceipt(copied: true) else { return nil }
        keepWayBack(to: chat, store: store, closedPull: number)
        if pendingShown, scope.mayWrite(in: workspace) { opened = chat }
        pending?.running = false
        if !pendingShown { pending = nil }
        return chat
    }

    /// Creates the workspace, starts a session in it and hands the waiting messages to that session's own durable
    /// queue, in order. Returns that session.
    private func run(_ request: CloudWorkspaceCreateRequest, round: Int, in scope: OrganizationStores) async -> ChatCacheKey? {
        await settled()
        guard valid else { return nil }
        if persistence?.failed == true {
            fail(.notSaved)
            return nil
        }
        // A create cut short when the app closed is saved: the same request again reuses its key. Until the journal
        // answers, it is unknown whether one is saved, so nothing gets a new key.
        if !restored, let journal, let owner {
            do { intent = try await journal.createIntent(owner.account, organizationID: owner.organizationID) } catch {
                fail(.notSaved)
                return nil
            }
            // The app can quit after the durable send but before the old receipt was removed.
            if let completedReceipt, intent.key == completedReceipt { intent.finish() }
            restored = true
        }
        // The account or organization changed meanwhile: this draft no longer speaks for it.
        guard valid else { return nil }
        // Kept after a refusal too: a replay can be refused after the server already made the workspace, and the
        // same key then finds it instead of making another.
        if let original = intent.request, intent.key != nil, original != request || receipt == nil {
            // A key-only journal has no proof that the current words belong to this receipt.
            let later = pending?.messages ?? []
            pending?.messages = []
            refuseHandoff(scopeDenied: false)
            if receipt == nil {
                receipt = NewSessionProjectReceipt(intent, project: nil, branch: original.baseBranch, agentName: nil, choice: nil)
                originals = []
            }
            giveBack(later)
            returned = []
            failure = .uncertain
            changed()
            return nil
        }
        let checking = pending?.checking == true
        let source = pending?.project
        guard scope.canStartWorkspace, checking || (projects.permits(request, source: source) && projects.permits(pending?.agent)) else {
            refuseHandoff(scopeDenied: !scope.canStartWorkspace)
            return nil
        }
        let fresh = intent.key == nil
        pullUnconfirmed = false
        if fresh, request.sourceBranch != nil, pending?.starts != selections {
            refuseHandoff(scopeDenied: false)
            return nil
        }
        let key = intent.key(for: request) { uuid().uuidString.lowercased() }
        if fresh, !checking, let pending {
            receipt = NewSessionProjectReceipt(intent, project: source, branch: pending.branch,
                                               agentName: pending.agentName, choice: pending.agent)
            receipt?.starts = pending.starts
            changed()
            await settled()
            guard valid else { return nil }
            guard !storageProblem else {
                if fresh { receipt = nil; intent.finish() }
                fail(.notSaved)
                return nil
            }
        }
        if let journal, let owner {
            do { try await journal.save(intent, account: owner.account, organizationID: owner.organizationID) } catch {
                if fresh { receipt = nil; intent.finish() }
                fail(.notSaved)
                return nil
            }
        }
        guard valid else { return nil }
        let confirmation = await scope.workspaces.starts.confirmation(request, starts: receipt?.starts ?? [])
        guard valid else { return nil }
        if receipt?.keepingDraft == true {
            guard !fresh, let workspace = receipt?.workspace, request.sourceBranch != nil,
                  confirmation != .unavailable else {
                pullUnconfirmed = true
                refuseHandoff(scopeDenied: false)
                return nil
            }
            return await keepPullDraft(in: scope, workspace: workspace, request: request, key: key)
        }
        guard confirmation == .confirmed else {
            if confirmation == .absent, receipt?.workspace != nil {
                receipt?.keepingDraft = true
            } else {
                pullUnconfirmed = true
            }
            if fresh { await clearReceipt() }
            refuseHandoff(scopeDenied: false)
            return nil
        }
        guard valid, receipt?.intent.key == key else { return nil }
        guard scope.canStartWorkspace, checking || (projects.permits(request, source: source) && projects.permits(pending?.agent)) else {
            if fresh { await clearReceipt() }
            refuseHandoff(scopeDenied: !scope.canStartWorkspace)
            return nil
        }
        let created: CloudWorkspaceDocument
        do {
            created = try await scope.workspaces.create(request, key: key)
        } catch let refusal as CloudRefusal {
            guard valid else { return nil }
            if let source, request.projectId == source.id { projects.refused(refusal, for: source) }
            if refusal.status == 403 || (refusal.status == 404 && refusal.code == "github_repository_unavailable") {
                scope.workspaces.starts.deny(refusal.repository ?? (request.repositories == nil ? request.repository : nil))
            }
            // A retry can fail validation while the first POST is still preparing its receipt.
            if fresh, refusal.status == 404, refusal.code == "repository_branch_not_found", receipt?.workspace == nil,
               await rejectBranch(repository: refusal.repository, name: refusal.branch, in: scope) { return nil }
            if fresh, refusal.status != 403, refusal.status != 404, ["repository_branch_required", "invalid_request",
                       "cloud_computer_build_required", "cloud_computer_rebuild_required", "repository_not_in_project",
                       "repository_not_installed", "cloud_computer_preparing", "cloud_computer_preparation_failed",
                       "cloud_unavailable"].contains(refusal.code) {
                await clearReceipt()
            } else if checking || refusal.status == 403 || refusal.status == 404 || refusal.code == "github_authorization_expired"
                || refusal.code == "github_connection_required" || (source != nil && refusal.code == "github_authorization_changed") {
                refuseHandoff(scopeDenied: false)
                failure = .uncertain
                Task { await scope.recheckMembership() }
                return nil
            }
            fail(.refused(refusal.code))
            return nil
        } catch {
            fail(.unreachable)
            return nil
        }
        guard valid else { return nil }
        let workspace = scope.key.workspace(created.id)
        guard receipt?.workspace == nil || receipt?.workspace == workspace else {
            refuseHandoff(scopeDenied: false)
            return nil
        }
        receipt?.workspace = workspace
        guard scope.mayWrite(in: workspace), correctionSource == nil || correctionSource == workspace else {
            refuseHandoff()
            return nil
        }
        pending?.made = true
        Task { await scope.workspaces.load() }
        if checking, originals.isEmpty {
            completedReceipt = key
            await clearReceipt()
            pending = nil
            return nil
        }
        if scope.workspaces.document(workspace)?.sourcePending == true {
            guard await sourceReady(workspace, in: scope) else { return nil }
        }
        let session = request.sourceBranch == nil ? scope.workspaces.startSession(in: workspace)
            : scope.workspaces.pullSession(in: workspace, reserved: receipt?.sessionID)
        guard let chat = session, let store = scope.chats.store(for: chat) else {
            // The workspace exists, so trying again would make another: its messages come back to the composer.
            giveBack(pending?.messages ?? [])
            pending?.messages = []
            fail(.noSession)
            return nil
        }
        if request.sourceBranch != nil { receipt?.sessionID = chat.chatID }
        destination = chat
        changed()
        await settled()
        guard valid else { return nil }
        guard !storageProblem else {
            pending?.made = false
            destination = nil
            fail(.notSaved)
            return nil
        }
        store.picked = pending?.agent
        await scope.workspaces.loadAgentOptions(workspace, again: checking)
        // Creation can make this workspace the page's model source. If the page started
        // the read, loadAgentOptions returns immediately. Join it before deciding
        // whether the message must stay in the composer, including a superseding read.
        while valid, let read = scope.workspaces.agentOptions(workspace), read.loading {
            await read.waitForLoad()
        }
        guard valid else { return nil }
        guard scope.mayWrite(in: workspace) else {
            refuseHandoff()
            return nil
        }
        let resource = scope.workspaces.agentOptions(workspace)
        guard checking || projects.permits(request, source: source),
              correctionSource == nil || (resource?.missed == false && resource?.loading == false) else {
            refuseHandoff(scopeDenied: false)
            return nil
        }
        let read = resource?.value
        // The destination decides what can be sent, even when the source offered a different model.
        switch read {
        case .options(let destinationOptions):
            let list = projects.agents.value?.options(using: destinationOptions) ?? destinationOptions
            store.picked = list.requested(store.picked, keeping: nil)
            if let choice = store.picked {
                if list.missing(agent: choice.agent, model: choice.model) != nil {
                    receipt?.correctionWorkspaceID = workspace.workspaceID
                    refuseHandoff(scopeDenied: false)
                    return nil
                }
                if !checking { picked = choice }
            }
        case .notServed:
            guard correctionSource == nil && projects.permits(pending?.agent) else {
                refuseHandoff(scopeDenied: false)
                return nil
            }
            if store.picked == nil {
                store.picked = AgentChoice(agent: CloudAgentID.claude.rawValue, model: "", permissionMode: "")
            }
        case nil:
            if correctionSource != nil || !projects.permits(pending?.agent) {
                refuseHandoff(scopeDenied: false)
                return nil
            }
        }
        let options = read == nil ? nil : store.sendOptions(read)
        if options != nil {
            await store.sender.load()
            // A resumed single-create receipt can still enter through the older
            // waiting screen. Identify its first prompt in the same queue, too.
            if let first = pending?.messages.first, store.startNotice == nil {
                guard valid, scope.mayWrite(in: workspace) else { refuseHandoff(); return nil }
                do {
                    try await store.saveStart(StartNotice(chatID: chat.chatID, unreadable: nil, firstID: first.id))
                } catch {
                    if valid { refuseHandoff(scopeDenied: false); failure = .notSaved }
                    return nil
                }
            }
        }
        // A destination model read may have been in flight. Check the running checkout
        // and the original pull after joining it, immediately before handing over words.
        if let receipt, !fresh || request.sourceBranch != nil || receipt.starts?.contains(where: { $0.start.destination != nil }) == true {
            let handoff = NewSessionStartHandoff(scope: scope, workspace: workspace, created: created, key: key, receipt: receipt) {
                self.valid && self.pending?.round == round && self.receipt?.intent.key == key
            } save: { target, issue in
                guard self.valid, self.pending?.round == round, self.receipt?.intent.key == key else { return false }
                if let target {
                    if self.receipt?.targets == nil { self.receipt?.targets = [:] }
                    self.receipt?.targets?[target.key.scope.repository] = target
                }
                if issue != nil || self.receipt?.targetIssue?.scope == target?.key.scope {
                    self.receipt?.targetIssue = issue
                }
                self.changed()
                await self.settled()
                return self.valid && !self.storageProblem && self.receipt?.intent.key == key
            }
            do { try await handoff.prepare() } catch {
                if valid { refuseHandoff(scopeDenied: false) }
                return nil
            }
            guard valid, scope.mayWrite(in: workspace) else { refuseHandoff(); return nil }
        }
        let checked = await scope.workspaces.starts.confirmation(request, starts: receipt?.starts ?? [])
        guard valid, receipt?.intent.key == key else { return nil }
        guard checked == .confirmed else {
            // A complete read proved closure after creation. Even if the pull reopens,
            // this receipt may only recover the words locally in its original session.
            if checked == .absent { receipt?.keepingDraft = true }
            pullUnconfirmed = checked == .unavailable
            refuseHandoff(scopeDenied: false)
            return nil
        }
        var left: [PendingMessage] = []
        // Photos rarely fit inside a message: then they go up first, from the session's composer, and it goes by itself.
        var goes = options != nil
        // Messages added while this ran go too, after the ones before them. After one that couldn't go, the rest wait
        // with it, so none goes ahead of it.
        while valid, let message = pending?.messages.first {
            guard scope.mayWrite(in: workspace) else {
                refuseHandoff()
                return nil
            }
            transferring.append(message)
            pending?.messages.removeFirst()
            if left.isEmpty, let options {
                do {
                    try await store.sender.send(SendContent(text: message.text, attachments: message.attachments),
                                                options: options, id: message.id)
                    #if DEBUG
                    if let probe = (scope.recovery as? CreationReplies)?.probe {
                        await probe.stopAfterTransfer(message.id, store: store)
                    }
                    #endif
                    transferring.removeAll { $0.id == message.id }
                    changed()
                    continue
                } catch SendError.tooLarge where !message.attachments.isEmpty {} catch { goes = false }
            }
            left.append(message)
        }
        guard valid else { return nil }
        // No agent this app can send with, or a send wasn't saved: the session shows why, with the words in its
        // composer.
        let words = left.map(\.text).filter { !$0.isEmpty }
        let files = left.flatMap(\.attachments)
        let held = !words.isEmpty || !files.isEmpty
        if held {
            guard scope.mayWrite(in: workspace) else {
                refuseHandoff()
                return nil
            }
            await store.composer.load()
            guard valid else { return nil }
            for file in files {
                guard scope.mayWrite(in: workspace) else {
                    refuseHandoff()
                    return nil
                }
                await store.composer.bring(file)
            }
            guard valid else { return nil }
            guard scope.mayWrite(in: workspace) else {
                refuseHandoff()
                return nil
            }
            store.composer.restore(words.joined(separator: "\n\n"), [])
            do {
                guard files.allSatisfy({ file in store.composer.items.contains { $0.id == file.id && $0.file != nil } })
                else { throw SendError.notSaved }
                try await store.composer.keepAsDraft([])
            } catch {
                guard valid else { return nil }
                pending?.messages = left
                pending?.made = false
                transferring = []
                destination = nil
                fail(.notSaved)
                return nil
            }
            guard valid else { return nil }
        }
        transferring = []
        completedReceipt = key
        receipt = nil
        originals = []
        destination = nil
        changed()
        await settled()
        guard valid else { return nil }
        intent.finish()
        if !storageProblem, let journal, let owner {
            try? await journal.save(intent, account: owner.account, organizationID: owner.organizationID)
        }
        guard valid else { return nil }
        let openingHere = pendingShown || (!held && presenting != nil)
        if openingHere, scope.mayWrite(in: workspace) {
            if !checking && (!text.isEmpty || !attachments.isEmpty) {
                goes = false
                await handOver(to: store.composer, in: scope)
            }
            guard valid else { return nil }
            if pendingShown || (!held && presenting != nil) {
                opened = chat
                handedTo[round] = chat
                if !pendingShown { opening = chat }
            }
        }
        if held, goes, !storageProblem, let options, let id = left.first?.id, scope.mayWrite(in: workspace) {
            store.sendFirstUpload(id: id, options: options, in: scope)
        }
        // Nothing lists the session until the server takes a message there, and one only saved on this iPhone may
        // never leave it. Until then what waits there, in its composer or saved for the server, keeps a way back, and
        // so do words spoken there that land later.
        if Self.waits(in: store) { keepWayBack(to: chat, store: store) }
        pending?.running = false
        // The screen that shows it turns into the session, then lets it go; with no screen it goes now.
        if !pendingShown { pending = nil }
        return chat
    }

    /// Keep the origin until the chat owns both the words and each local file. A change while copying
    /// starts another pass, never clearing a newer edit from the waiting field.
    private func handOver(to composer: ComposerModel, in scope: OrganizationStores) async {
        await composer.load()
        let before = composer.text
        var staged = Set<String>()
        while valid, scope.mayWrite(in: composer.key.workspace), pendingShown || presenting != nil {
            let words = text, tiles = attachments
            for id in staged.subtracting(tiles.map(\.id)) { composer.remove(id) }
            staged = Set(tiles.map(\.id))
            composer.text = before
            composer.add(words, [])
            for tile in tiles {
                guard valid, scope.mayWrite(in: composer.key.workspace) else { return }
                if let file = tile.prepared {
                    if !composer.items.contains(where: { $0.id == file.id && $0.file != nil }) {
                        await composer.bring(file)
                    }
                } else if !composer.items.contains(where: { $0.id == tile.id }) {
                    composer.add("", [tile])
                }
            }
            guard valid, scope.mayWrite(in: composer.key.workspace) else { return }
            do {
                try await verifyDraft(composer, tiles: tiles)
            } catch {
                guard valid else { return }
                for id in staged { composer.remove(id) }
                composer.text = before
                storageProblem = true
                return
            }
            guard valid, scope.mayWrite(in: composer.key.workspace), pendingShown || presenting != nil else { return }
            guard words == text, tiles == attachments else { continue }
            handoffScope = scope
            for tile in tiles where tile.state == .preparing { moved[tile.id] = composer }
            text = ""
            attachments = []
            return
        }
    }

    private func verifyDraft(_ composer: ComposerModel, tiles: [DraftAttachment]) async throws {
        try await composer.keepAsDraft([])
        guard let saved = try await composer.files.draft(composer.key), saved.text == composer.text,
              tiles.allSatisfy({ tile in
                  saved.items.contains { $0.id == tile.id && (tile.prepared == nil || $0.file == tile.id) }
              }) else { throw SendError.notSaved }
    }

    #if DEBUG
    @ObservationIgnored private(set) var importTask: Task<Void, Never>?
    #endif

    func imported(_ attachment: DraftAttachment) {
        guard valid else { return }
        guard let composer = moved.removeValue(forKey: attachment.id) else { return place(attachment) }
        guard let file = attachment.prepared else {
            if composer.items.contains(where: { $0.id == attachment.id }) { composer.arrived(attachment) }
            return
        }
        let task = Task {
            guard valid else { return }
            guard handoffScope?.mayWrite(in: composer.key.workspace) == true else {
                guard composer.isPreparing(file.id) else { return }
                return composer.arrived(DraftAttachment(id: file.id, name: file.name, state: .failed))
            }
            await composer.finishImport(file)
        }
        #if DEBUG
        importTask = task
        #endif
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
    private func keepWayBack(to chat: ChatCacheKey, store: ChatStore, closedPull: Int? = nil) {
        unsent.removeAll { $0.chat == chat }
        unsent.append((chat: chat, store: store, closedPull: closedPull))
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
        valid = false
        for item in starts { item.invalidate() }
        starts = []
        projects.invalidate()
        receipt = nil
        originals = []
        returned = []
        transferring = []
        destination = nil
        repositoryID = nil
        start = nil
        otherStarts = []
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
    }

    // Saved with the starts so a crash before the App Group unlink cannot replay a retired start.
    private(set) var sharedReceipts = Set<String>()
    var shareNeedsCheck = false

    func receive(_ session: SharedSession, project: CloudProject?, in scope: OrganizationStores) -> WorkspaceStart? {
        guard valid, loadedDraft, scope.newWorkspace === self, scope.canReceiveShares,
              session.account == owner?.account, session.organizationID == owner?.organizationID,
              !sharedReceipts.contains(session.id), let request = session.intent.request,
              Set(session.items.map(\.id)).isDisjoint(with: attachments.map(\.id) + starts.flatMap { $0.snapshot.fileIDs }),
              (session.legacy ? project == nil : project?.id == session.projectID),
              scope.ownsSharedSources(session.starts, legacy: session.legacy) else { return nil }
        let agent = session.choice.agent
        let name = scope.shareModels?.agent(agent)?.name ?? agent
        var receipt = NewSessionProjectReceipt(session.intent, project: project, branch: request.baseBranch,
            agentName: AgentNames.product(agentID: agent, name: name), choice: session.choice)
        receipt.starts = session.starts.map { .init(start: $0, defaultBranch: $0.branch) }
        let message = PendingMessage(id: session.promptID, text: session.text, attachments: [], sharedFiles: session.items)
        var progress = WorkspaceProgress(chatID: session.chatID, since: session.sharedAt)
        progress.shared = true
        let saved = NewSessionSnapshot(text: "", attachments: [], waiting: [message],
                                       receipt: session.id, attempt: receipt, progress: progress)
        guard let item = WorkspaceStart(saved: saved, home: self) else { return nil }
        sharedReceipts.insert(item.id)
        starts.insert(item, at: 0)
        changed()
        return item
    }

    // Changing a definitively rejected body is a new, explicitly confirmed create.
    // The prompt, chat, private files and any later edits keep their identities.
    func resendShared(_ item: WorkspaceStart, from pick: NewSessionStart, in scope: OrganizationStores) -> WorkspaceStart? {
        guard valid, scope.newWorkspace === self, scope.startsActive, scope.canReceiveShares, scope.chats.online,
              !storageProblem, item.progress.shared == true, item.progress.end == nil,
              item.destination == nil, item.flight == nil,
              item.progress.refusal != nil || (!item.progress.submitted && item.progress.sharedIssue == .source),
              !item.dictating, !item.attachments.contains(where: { $0.state == .preparing }),
              let index = starts.firstIndex(where: { $0 === item }), var picks = item.receipt.starts?.map(\.start),
              let changedIndex = picks.firstIndex(where: { $0.scope == pick.scope }), pick.branch != nil,
              pick.branch != picks[changedIndex].branch, let owner else { return nil }
        picks[changedIndex] = pick
        let project = item.receipt.project
        guard let request = SharedSession.request(owner.organizationID, project?.id ?? item.request.repository,
                                                  project == nil, picks), request.isValid else { return nil }
        var intent = CloudCreateIntent()
        let id = intent.key(for: request) { uuid().uuidString.lowercased() }
        var receipt = NewSessionProjectReceipt(intent, project: project, branch: request.baseBranch,
                                                agentName: item.receipt.agentName, choice: item.receipt.choice)
        receipt.starts = picks.map { .init(start: $0, defaultBranch: $0.branch) }
        var snapshot = item.snapshot
        snapshot.receipt = id
        snapshot.attempt = receipt
        snapshot.progress = WorkspaceProgress(chatID: item.progress.chatID, since: .now, shared: true)
        guard let next = WorkspaceStart(saved: snapshot, home: self) else { return nil }
        starts[index] = next
        item.invalidate()
        changed()
        next.retry(in: scope)
        return next
    }

    func begin(in scope: OrganizationStores, sending: Bool, now: Date = Date()) -> WorkspaceStart? {
        guard valid, scope.newWorkspace === self, loadedDraft, scope.canStartWorkspace, canBegin, !storageProblem,
              interrupted == nil, sending ? canQueue : !attachments.contains(where: { $0.state == .preparing }),
              let request = startRequest(in: scope.workspaces, verify: true), request.isValid else { return nil }
        var name: String?
        if let (options, choice) = agentChoice(in: scope.workspaces) {
            guard options.missing(agent: choice.agent, model: choice.model) == nil else { return nil }
            picked = choice
            name = options.agent(choice.agent).map { AgentNames.product(agentID: $0.id, name: $0.name) }
        }
        var pinned = CloudCreateIntent()
        let id = pinned.key(for: request) { uuid().uuidString.lowercased() }
        guard pinned.body != nil else { return nil }
        var attempt = NewSessionProjectReceipt(pinned, project: projects.selected,
            branch: request.sourceBranch ?? request.baseBranch ?? repository?.defaultBranch, agentName: name, choice: picked)
        attempt.starts = selections
        let progress = WorkspaceProgress(chatID: uuid().uuidString.lowercased(), since: now)
        let content = sending ? sendingParts() : (messages: [], tail: text, files: attachments)
        let saved = NewSessionSnapshot(text: content.tail, attachments: content.files, waiting: content.messages,
                                       receipt: id, attempt: attempt, progress: progress)
        guard let item = WorkspaceStart(saved: saved, home: self) else { return nil }
        applying = true
        returned = []
        text = ""
        attachments = []
        selection = NSRange()
        failure = nil
        projects.leaveEntry()
        starts.insert(item, at: 0)
        if sending && (returnedFailure == nil || content.messages.isEmpty) { item.enqueue() }
        returnedFailure = nil
        returnedDraft = nil
        applying = false
        changed()
        item.check(in: scope)
        return item
    }

    func reject(_ item: WorkspaceStart, repository slug: String?, branch: String?) -> Bool {
        guard let choices = item.receipt.starts, let selection = choices.first(where: {
            if let slug { return $0.scope.repository.caseInsensitiveCompare(slug) == .orderedSame }
            return choices.count == 1
        }), let missing = branch ?? selection.start.branch ?? selection.defaultBranch,
            selection.scope.accepts(missing) else { return false }
        let expected = selection.start.branch ?? selection.defaultBranch ?? item.request.baseBranch
        guard expected == nil || expected == missing else { return false }
        return returnFailed(item, code: "repository_branch_not_found", rejected: selection.start.rejected(missing))
    }

    func returnFailed(_ item: WorkspaceStart, code: String, rejected: NewSessionStart? = nil) -> Bool {
        guard valid, item.progress.shared != true, pending == nil, interrupted == nil, text.isEmpty, attachments.isEmpty, returned.isEmpty,
              starts.contains(where: { $0 === item }), picked == nil || picked == item.receipt.choice else { return false }
        if selections != item.receipt.starts {
            // On cold launch the repository directory may still be loading.
            guard repository == nil, projects.rows == nil, item.receipt.project == nil,
                  repositoryID == item.request.repository, let saved = item.receipt.starts?.first,
                  saved.start == start || (start == nil && saved.start.branch == branch) else { return false }
        }
        applying = true
        if let rejected {
            if let project = item.receipt.project { projects.pickStart(rejected, in: project) } else { start = rejected }
        }
        picked = item.receipt.choice
        text = item.composedText
        attachments = []
        giveBack(item.messages)
        attachments += item.attachments
        refit()
        returnedDraft = .init(text: item.words, tiles: item.attachments.map { .init(id: $0.id, name: $0.name) })
        returnedFailure = code
        failure = .refused(code)
        rejectedID = item.id
        starts.removeAll { $0 === item }
        applying = false
        changed()
        return true
    }

    // Only a proven terminal outcome permits a separate start. Preserve all
    // prompt identities and leave the independent Home field untouched.
    func restart(_ item: WorkspaceStart, in scope: OrganizationStores) -> WorkspaceStart? {
        guard valid, scope.newWorkspace === self, scope.canStartWorkspace, scope.startsActive, !storageProblem,
              let index = starts.firstIndex(where: { $0 === item }), item.flight == nil,
              item.receipt.workspace.map({ scope.authorizes(.workspace($0)) && !scope.isViewOnly($0) }) ?? true,
              item.progress.end == .cancelled || item.progress.end == .failed,
              !item.dictating, !item.attachments.contains(where: { $0.state == .preparing }) else { return nil }
        var fresh = CloudCreateIntent()
        let key = fresh.key(for: item.request) { uuid().uuidString.lowercased() }
        guard key != item.id, fresh.body == item.receipt.intent.body else { return nil }
        var attempt = NewSessionProjectReceipt(fresh, project: item.receipt.project, branch: item.receipt.branch,
                                               agentName: item.receipt.agentName, choice: item.receipt.choice)
        attempt.starts = item.receipt.starts
        attempt.replacements = item.receipt.replacements
        var saved = item.snapshot
        saved.receipt = key
        saved.destination = nil
        saved.attempt = attempt
        saved.progress = WorkspaceProgress(chatID: uuid().uuidString.lowercased(), since: Date(), shared: item.progress.shared)
        guard let next = WorkspaceStart(saved: saved, home: self) else { return nil }
        next.presented = item.presented
        next.selection = item.selection
        item.invalidate()
        starts[index] = next
        restarted = restarted.filter { $0.value != item.id }
        restarted[item.id] = key
        changed()
        next.check(in: scope)
        return next
    }

    private(set) var rejectedID: String?
    private(set) var finished: [String: (chat: ChatCacheKey, focused: Bool)] = [:]

    func retire(_ item: WorkspaceStart, store: ChatStore) {
        guard valid else { return }
        if finished.count >= 16, let first = finished.keys.first { finished[first] = nil }
        // Only a visible start continues straight into the chat. A later visit
        // from Home should still offer a picture copied while the user was away.
        if item.presented, item.progress.admitted == true { store.openingAfterSend = true }
        finished[item.id] = (store.key, item.focused)
        starts.removeAll { $0 === item }
        changed()
    }

    /// The creator screen on display, so a create finishing after you left doesn't move a later one.
    var presenting: UUID? {
        didSet { if presenting != nil, presenting != oldValue { editorRevision += 1 } }
    }

    @discardableResult
    func finishDictation(_ voice: VoiceInput, on screen: UUID, in scope: OrganizationStores) -> Task<Void, Never>? {
        // Done and Close can overlap. Only the first to finish listening owns the result.
        guard let finishing = voice.leave() else { return nil }
        let keep = dictationInsertion(on: screen, in: scope)
        return Task { keep(await finishing.value) }
    }

    /// Capture the insertion before the tick awaits recognition or Close clears the presentation.
    func dictationInsertion(on screen: UUID, in scope: OrganizationStores) -> (String) -> Void {
        let revision = editorRevision, insertion = selection, ownsEditor = presenting == screen
        let round = rounds, target = destination
        return { [self] words in
            let unchanged = ownsEditor && editorRevision == revision
            guard !words.isEmpty, valid, scope.newWorkspace === self, scope.canEditWorkspaceDraft,
                  rounds == round, destination == target else { return }

            // A reopened editor may already have closed again. Append without replacing its selection.
            let range = unchanged ? insertion : NSRange(location: text.utf16.count, length: 0)
            let edit = ComposerSpeech(words, in: fieldText, at: range).edit
            fieldText = edit.text
            if unchanged { selection = NSRange(location: edit.cursor, length: 0) }
            if !attachments.isEmpty { refit() }
        }
    }
}

extension OrganizationStores {
    private var cloudMembership: CloudOrganizationSummary? {
        guard authorizes(.createWorkspace(key)), let organization = organization(), organization.id == key.organizationID,
              organization.workspaceCapabilities.cloud, ["owner", "admin", "member"].contains(organization.role) else { return nil }
        return organization
    }

    /// A member can keep working on a private draft even when their seat prevents a new workspace.
    var canEditWorkspaceDraft: Bool { cloudMembership != nil }
    var canStartWorkspace: Bool { cloudMembership?.viewOnly == false }
}

/// A refresh can change the page between the tap and sheet presentation.
/// Render the tapped selection, then check its owner again before applying a choice.
@MainActor struct NewSessionStartRepair: Identifiable {
    enum Kind { case source, target, shared }
    let id = UUID()
    let selection: NewSessionStartSelection
    let kind: Kind
    let project: CloudProject?
    private let store: WorkspaceStore
    private let entryID: UUID?
    private let receiptKey: String?
    private let pending: WorkspaceStart?

    init(_ selection: NewSessionStartSelection, kind: Kind, in scope: OrganizationStores, pending: WorkspaceStart? = nil) {
        self.selection = selection
        self.kind = kind
        self.pending = pending
        store = scope.workspaces
        project = pending.map { $0.receipt.project } ?? scope.newWorkspace.projects.selected
        entryID = scope.newWorkspace.projects.entryID
        receiptKey = scope.newWorkspace.receiptKey
    }

    func picker(_ pick: @escaping (NewSessionStart) -> Void) -> NewSessionStartPicker {
        let key = selection.scope
        return NewSessionStartPicker(store: store, repository: key.repository, projectID: key.projectID,
                                     defaultBranch: kind == .shared ? nil : selection.defaultBranch, selected: selection.start.branch,
                                     repositoryID: key.repositoryID, current: selection.start,
                                     allowPullRequests: kind == .source && (project?.repositories.count ?? 1) == 1,
                                     allowTarget: kind != .shared, targetOnly: kind == .target,
                                     requiresSource: kind == .source, pick: pick)
    }

    func apply(_ next: NewSessionStart, in scope: OrganizationStores) {
        let draft = scope.newWorkspace
        guard pending == nil, store === scope.workspaces, scope.authorizes(.createWorkspace(scope.key)),
              scope.canEditWorkspaceDraft, draft.pending == nil, next.scope == selection.scope,
              draft.projects.entryID == entryID, draft.receiptKey == receiptKey else { return }
        if kind == .target {
            // A saved receipt can outlive the repository selected for the next draft.
            guard receiptKey != nil, draft.confirmedWorkspace, draft.targetIssue == selection,
                  case .target = draft.startNotice(in: store), let target = next.destination,
                  next == selection.start.merging(into: target) else { return }
            draft.replaceTarget(next, in: scope)
            return
        }
        guard kind == .source, !draft.projects.awaitingChoice, draft.interrupted == nil,
              draft.selections.contains(selection) else { return }
        if let project { draft.projects.pickStart(next, in: project) }
        else { draft.pickStart(next, in: scope) }
    }

    func matches(_ item: WorkspaceStart, in scope: OrganizationStores) -> Bool {
        guard pending === item, store === scope.workspaces, scope.startsActive,
              scope.authorizes(.starting(scope.key, item.id)), scope.newWorkspace.starts.contains(where: { $0 === item }) else { return false }
        return kind == .target ? item.targetIssue == selection : item.receipt.starts?.contains(selection) == true
    }
}

struct WorkspaceCreator: View {
    let scope: OrganizationStores
    var listening = false
    let opened: (Route) -> Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var sheet: Sheet?
    @State private var screen = UUID()
    @State private var voice = VoiceInput()
    @State private var started = false
    @State private var focused = false

    private enum Sheet: Identifiable {
        case repositories, branches, repair(NewSessionStartRepair)

        var id: String {
            switch self {
            case .repositories: "repositories"
            case .branches: "branches"
            case .repair(let repair): repair.id.uuidString
            }
        }
    }

    private var draft: WorkspaceDraft { scope.newWorkspace }
    private var store: WorkspaceStore { scope.workspaces }
    private func focusOnOpen() {
        guard !started, editable, draft.presenting == screen else { return }
        started = true
        if projects.entryID == nil && projects.entryNotice == nil {
            draft.selection = NSRange(location: draft.text.utf16.count, length: 0)
        }
        if listening { dictate() } else { focused = true }
    }

    private var editable: Bool { scope.canEditWorkspaceDraft }
    private var projects: NewSessionProjects { draft.projects }
    private var project: CloudProject? { projects.selected }
    private var projectName: String? {
        if projects.awaitingChoice { return nil }
        return projects.rows == nil ? draft.repository?.repository : project?.name
    }

    private var singleStart: NewSessionStartSelection? {
        draft.selections.count == 1 ? draft.selections.first : nil
    }

    private var problem: NewSessionStartSelection? {
        draft.selections.first { $0.start.missingBranch != nil } ?? draft.selections.first { item in
            item.plan(store.starts, single: draft.selections.count == 1, verify: true) == nil
        }
    }

    private var suffix: String? {
        if let missing = problem?.start.missingBranch { return missing }
        guard let singleStart else { return nil }
        return singleStart.start.suffix(defaultBranch: singleStart.effectiveDefault(in: store.starts))
    }

    private var startTitle: String {
        if let project, project.repositories.count > 1 {
            return String(localized: "\(project.repositories.count) repositories")
        }
        return suffix ?? singleStart?.effectiveDefault(in: store.starts) ?? String(localized: "Default branch")
    }

    private var agentChoice: (options: CloudAgentOptions, choice: AgentChoice)? {
        draft.agentChoice(in: store)
    }

    private var source: ChatCacheKey.Workspace? { draft.correctionSource ?? store.agentSource }

    private var choiceToReplace: (options: CloudAgentOptions, choice: AgentChoice)? {
        draft.correctionSource == nil ? agentChoice : draft.correction(in: store)
    }

    private var missingChoice: String? {
        guard let (options, choice) = choiceToReplace,
              let reason = options.missing(agent: choice.agent, model: choice.model) else { return nil }
        if reason == ChatSendQueue.missingModel { return AgentNames.model(id: choice.model) }
        return AgentNames.product(agentID: choice.agent, name: options.agent(choice.agent)?.name ?? choice.agent)
    }

    private var models: ComposerAgentMenu? {
        guard let agentChoice else { return nil }
        return ComposerAgentMenu(agentChoice.options, wanted: agentChoice.choice, savedAgent: nil)
    }

    private var ready: Bool { eligible && draft.canQueue }
    private var eligible: Bool {
        guard scope.canStartWorkspace, draft.loadedDraft, draft.canBegin, !draft.storageProblem, missingChoice == nil else { return false }
        if draft.interrupted != nil { return draft.canResumeCorrection(in: store) }
        guard draft.startRequest(in: store, verify: true)?.isValid == true else { return false }
        if project != nil { return true }
        guard let repository = draft.repository,
              case .listing(let list) = store.repositories.value,
              list.repositories?.contains(where: { $0.id == repository.id }) == true else { return false }
        if let source {
            switch store.agentOptions(source)?.value {
            case .options: return agentChoice != nil && missingChoice == nil
            case .notServed: break
            case nil: return false
            }
        }
        return true
    }

    private var content: some View {
        VStack(spacing: 8) {
            if let organization = scope.organization() {
                if !organization.workspaceCapabilities.cloud || (editable && organization.viewOnly) {
                    blocked(organization)
                } else if editable {
                    recoveries
                    notices
                }
                if editable && voice.active {
                    ScrollView {
                        NewSessionVoice(voice: voice, draft: draft, finish: finishDictation)
                    }
                    .defaultScrollAnchor(.bottom)
                    .scrollBounceBehavior(.basedOnSize)
                } else if editable {
                    field
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .background(ZerosColor.canvas.ignoresSafeArea())
        #if DEBUG
        .overlay(alignment: .topLeading) {
            if let probe = NewSessionTyping.shared { NewSessionTypingControls(probe: probe, scope: scope) }
        }
        #endif
    }

    private var page: some View {
        content
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden()
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { projects.leaveEntry(); dismiss() }
                        .dynamicTypeSize(.large)
                        .accessibilityLabel("Close")
                        .accessibilityIdentifier("close-new-session")
                }
                ToolbarItem(placement: .principal) {
                    Text("New session").font(.system(size: 17, weight: .semibold))
                        .dynamicTypeSize(.large).accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("new-session-title")
                }
            }
    }

    private var editor: some View {
        page
            .onAppear {
                draft.presenting = screen
                draft.settleUnsent()
                focusOnOpen()
            }
            .onDisappear {
                finishDictation()
                if draft.presenting == screen { draft.presenting = nil }
            }
            .onChange(of: editable) {
                if editable {
                    focusOnOpen()
                } else {
                    started = false
                    projects.leaveEntry()
                    voice.cancel()
                    focused = false
                    sheet = nil
                    if scope.organization() == nil { dismiss() }
                }
            }
            .onChange(of: voice.active) {
                if !voice.active, editable, draft.presenting == screen { focused = true }
            }
            .onChange(of: draft.opened) { _, chat in
                guard let chat, draft.presenting == screen, !draft.pendingShown else { return }
                draft.opened = nil
                if !opened(.chat(chat)) { draft.settleUnsent() }
            }
    }

    private var recentProjectIDs: [String] {
        project == nil && projects.rows != nil ? store.usedProjectIDs : []
    }

    private var shouldLoadProjects: Bool { editable || projects.entryID != nil }
    private var optionsSource: ChatCacheKey.Workspace? { editable ? source : nil }

    private func entryChanged() {
        guard projects.entryID != nil else { return }
        sheet = nil
        if editable && !voice.active { focused = true }
        Task<Void, Never> { await projects.refresh(in: scope) }
    }

    private func refresh(reconnected: Bool) {
        if projects.entryID == nil {
            Task<Void, Never> { await scope.recheckMembership() }
        }
        guard shouldLoadProjects else { return }
        Task<Void, Never> {
            if reconnected {
                await projects.reconnect(in: scope)
                await draft.recheckStarts(in: store)
            } else {
                await projects.refresh(in: scope)
            }
        }
    }

    private var projectUpdates: some View {
        editor
            .onChange(of: store.repositories.ended) { projects.legacyUpdated(in: scope) }
            .onChange(of: projects.entryID) { entryChanged() }
            .onChange(of: draft.loadedDraft) { projects.reconcile(in: scope) }
            .onChange(of: recentProjectIDs) { projects.reconcile(in: scope) }
            .onChange(of: scope.chats.online) {
                if scope.chats.online { refresh(reconnected: true) }
            }
            .onChange(of: scenePhase) {
                if scenePhase == .active { refresh(reconnected: false) }
            }
    }

    var body: some View {
        projectUpdates
            .task { if projects.entryID == nil { await scope.recheckMembership() } }
            .task(id: scope.organization()) {
                draft.loadDraft()
                if shouldLoadProjects { await projects.refresh(in: scope) }
            }
            .task(id: optionsSource) {
                if let optionsSource { await store.loadAgentOptions(optionsSource, again: true) }
            }
            .task(id: draft.selections) {
                if editable { await draft.recheckStarts(in: store) }
            }
            .sheet(item: $sheet, onDismiss: { focused = editable && !voice.active }) { item in
                picker(item)
            }
    }

    @ViewBuilder private func picker(_ item: Sheet) -> some View {
        switch item {
        case .repositories:
            if projects.legacy != nil {
                RepositoryPicker(store: store, selection: draft.repository) { draft.choose($0) }
            } else {
                NewSessionProjectsPicker(scope: scope)
            }
        case .repair(let repair):
            repair.picker { next in
                guard sheet?.id == item.id, draft.presenting == screen else { return }
                repair.apply(next, in: scope)
                if repair.kind == .source, repair.project != nil { sheet = nil }
            }
        case .branches:
            if let project {
                NewSessionProjectsBranches(project: project, projects: projects, store: store).id(project.id)
            } else if let repository = draft.repository {
                NewSessionStartPicker(store: store, repository: repository.repository, projectID: repository.projectId,
                                      defaultBranch: repository.defaultBranch, selected: draft.branch, current: draft.start,
                                      allowPullRequests: true) { draft.pickStart($0, in: scope) }
                    .id(repository.startScope(scope.key))
            }
        }
    }

    private func blocked(_ organization: CloudOrganizationSummary) -> some View {
        Group {
            if !organization.workspaceCapabilities.cloud {
                HStack(spacing: 12) {
                    Image("lucide-plus").accessibilityHidden(true)
                    Text("Cloud workspaces are off").font(.body)
                    Spacer()
                }
                .padding(.horizontal, 16).frame(minHeight: 48)
                .background(ZerosColor.surface, in: Capsule()).accessibilityAddTraits(.isStaticText)
            } else {
                seatWords(organization, held: organization.seat == "hold")
            }
        }
        .font(.subheadline).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
    }

    private func seatWords(_ organization: CloudOrganizationSummary, held: Bool) -> Text {
        held ? Text("You’re on hold in \(organization.name). Ask an owner to free a seat.") : Text("New workspaces need Pro.")
    }

    @ViewBuilder private var recoveries: some View {
        let held = draft.starts.filter(\.awaitingDecision)
        if !held.isEmpty {
            ScrollView {
                VStack(spacing: ComposerSize.cardGap) {
                    ForEach(held, id: \.id) { item in
                        StartRecoveryCard(item: item, scope: scope) {
                            item.presented = opened(.starting(scope.key, item.id))
                        } restarted: { next in
                            next.presented = opened(.starting(scope.key, next.id))
                        }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize).defaultScrollAnchor(.bottom)
        }
    }

    @ViewBuilder private var notices: some View {
        if draft.pending == nil, let notice = draft.startNotice(in: store) {
            Text(verbatim: notice.message)
                .font(.subheadline).foregroundStyle(ZerosColor.secondary)
                .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            Button(notice.button) { handle(notice) }
                .buttonStyle(.glass).controlSize(.large)
                .accessibilityIdentifier(notice.buttonID)
        } else {
            otherNotices
        }
    }

    private func handle(_ notice: NewSessionStartNotice) {
        guard draft.presenting == screen, draft.startNotice(in: store) == notice else { return }
        switch notice {
        case .closed:
            if let singleStart { sheet = .repair(.init(singleStart, kind: .source, in: scope)) }
        case .kept:
            Task {
                guard let chat = await draft.openKeptPull(in: scope), draft.presenting == screen else { return }
                _ = opened(.chat(chat))
            }
        case .unchecked:
            if draft.interrupted != nil {
                _ = draft.send(in: scope, checking: true)
            } else {
                Task { await draft.recheckStarts(in: store) }
            }
        case .target:
            if let issue = draft.targetIssue { sheet = .repair(.init(issue, kind: .target, in: scope)) }
        }
    }

    @ViewBuilder private var otherNotices: some View {
        if draft.interrupted != nil && draft.pending == nil && !ready {
            if draft.correctionSource == nil || draft.targetIssue != nil || draft.pullUnconfirmed {
                if draft.failure == .notSaved {
                    Text(CreateFailure.notSaved.message).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                } else if draft.confirmedWorkspace {
                    Text("Couldn’t confirm the workspace branch.").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                } else {
                    Text("Not sure if it was made").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                }
            }
            Text(verbatim: draft.interruptedName).font(.subheadline)
            if draft.correctionSource == nil || missingChoice == nil || draft.canCheckPullDraft {
                Button("Check again") {
                    guard draft.presenting == screen else { return }
                    _ = draft.send(in: scope, checking: true)
                }
                .buttonStyle(.glass).frame(minHeight: 44).disabled(draft.storageProblem)
            }
        }
        let missing = projects.awaitingChoice ? projects.entryNotice?.line : nil
        let notice = missing ?? scope.organization().flatMap { projects.notice(in: $0) }
        if let notice {
            Text(verbatim: notice).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                .multilineTextAlignment(.center).padding(.horizontal, 16)
        }
        if let missingChoice, let (options, choice) = choiceToReplace, let organization = scope.organization(),
           draft.correctionSource != nil || notice == nil {
            let correction = draft.correctionSource
            Text("\(missingChoice) isn’t set up for \(organization.name).")
                .font(.subheadline).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
            Menu("Pick another") {
                ForEach(options.offeredAgents, id: \.id) { agent in
                    let name = AgentNames.product(agentID: agent.id, name: agent.name)
                    if agent.id == choice.agent {
                        ForEach(agent.models, id: \.id) { model in
                            Button(AgentNames.model(model.label, agentName: agent.name)) {
                                var replacement = choice
                                replacement.model = model.id
                                draft.replaceAgent(choice, with: replacement, source: correction, in: scope)
                            }
                        }
                    } else {
                        Button(name) {
                            let pick = AgentChoice(agent: agent.id, model: "", permissionMode: "")
                            draft.replaceAgent(choice, with: pick, source: correction, in: scope)
                        }
                    }
                }
                ForEach(options.unofferedAgents, id: \.id) { agent in
                    Button(AgentNames.product(agentID: agent.id, name: agent.name)) {}.disabled(true)
                }
            }
            .buttonStyle(.glass).frame(minHeight: 44)
        } else if notice == nil {
            draftNotice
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
    }

    @ViewBuilder private var draftNotice: some View {
        if draft.storageProblem {
            Button("Couldn’t save draft. Try again") { draft.retrySaving() }
                .frame(minHeight: 44)
        } else if projects.entryID != nil {
            if projects.failed {
                Button("Try again") { Task { await projects.refresh(in: scope) } }.frame(minHeight: 44)
            }
        } else if let item = problem, draft.interrupted == nil {
            let retry = { sheet = .repair(.init(item, kind: .source, in: scope)) }
            if let missing = item.start.missingBranch {
                Text("Branch \(missing) is gone.").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                Button("Pick another") { retry() }.buttonStyle(.glass).frame(minHeight: 44)
            } else if item.start.pullNumber != nil, store.starts[item.scope]?.pulls.failed == true || store.starts[item.scope]?.denied == true {
                Button("Couldn’t load pull requests.") { retry() }.frame(minHeight: 44)
            } else if store.starts[item.scope]?.branches.failed == true || store.starts[item.scope]?.denied == true {
                Button("Couldn’t load branches. Try again") { retry() }.frame(minHeight: 44)
            } else if store.starts[item.scope]?.branches.value != nil || store.starts[item.scope]?.pulls.value != nil {
                Button("Pick another") { retry() }.buttonStyle(.glass).frame(minHeight: 44)
            }
        } else if draft.interrupted == nil, let failure = draft.shownFailure, failure != .refused("repository_branch_not_found") {
            if let code = draft.returnedFailure, WorkspaceStart.seatEnded.contains(code), let organization = scope.organization() {
                // As `blocked` says it once the organization is read again.
                seatWords(organization, held: code == "organization_member_on_hold")
                    .font(.subheadline).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
            } else if draft.returnedFailure != nil {
                Text("The workspace couldn’t be made.").font(.subheadline)
                    .foregroundStyle(ZerosColor.deletionText).multilineTextAlignment(.center)
            } else {
                Text(failure.message).font(.subheadline).multilineTextAlignment(.center)
            }
        } else if let notice = projects.entryNotice {
            Text(verbatim: notice.line).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                .multilineTextAlignment(.center)
        } else if let project, project.readyCopy == "building" {
            Text("\(project.name) is still being built. This takes a little longer.")
                .font(.subheadline).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
                .padding(.horizontal, 16)
        } else if let source, projects.agents.value == nil, store.agentOptions(source)?.failed == true {
            Button("Couldn’t load models. Try again") {
                Task { await store.loadAgentOptions(source, again: true) }
            }.frame(minHeight: 44)
        }
    }

    private var field: some View {
        @Bindable var draft = draft
        return NewSessionField(text: $draft.fieldText, selection: $draft.selection, focused: $focused, busy: draft.creating,
                               ready: ready, dictate: dictate, send: create, paste: draft.pasteFiles,
                               canHold: eligible && draft.interrupted == nil && !draft.attachments.contains { $0.state == .preparing },
                               hold: { start(sending: false) }) {
            NewSessionOptions(projects: projects, store: store, project: projectName,
                              branch: startTitle, suffix: suffix, missing: problem?.start.missingBranch != nil,
                              models: models, pickProject: { sheet = .repositories }, pickBranch: { sheet = .branches }) { choice in
                guard let models, let agentChoice, models.now == agentChoice.choice, editable else { return }
                let next = models.pick(choice)
                guard agentChoice.options.missing(agent: next.agent, model: next.model) == nil else { return }
                draft.picked = agentChoice.options.requested(next, keeping: nil)
            }
        } add: {
            AttachmentAddMenu(composer: draft, plain: true)
        } tiles: {
            if !draft.attachments.isEmpty {
                AttachmentStrip(store: draft, session: true)
            }
        }
        .onChange(of: draft.text) { if !draft.attachments.isEmpty { draft.refit() } }
    }

    private func dictate() {
        focused = false
        Task {
            guard draft.presenting == screen, editable else { return }
            await voice.start()
        }
    }

    private func finishDictation() {
        draft.finishDictation(voice, on: screen, in: scope)
    }

    private func start(sending: Bool) {
        guard draft.presenting == screen, eligible, let item = draft.begin(in: scope, sending: sending) else { return }
        focused = false
        if sending { ComposerPasteOffer.shared.sentFromWorkspace() }
        item.presented = opened(.starting(scope.key, item.id))
    }

    private func create() {
        guard ready, draft.presenting == screen else { return }
        if draft.interrupted == nil { start(sending: true); return }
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
        ComposerPasteOffer.shared.sentFromWorkspace()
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
