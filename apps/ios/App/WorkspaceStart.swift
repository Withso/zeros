import Foundation
import Observation
import Synchronization
import ZerosCore

nonisolated struct WorkspaceProgress: Codable, Sendable {
    enum Phase: String, Codable, Sendable { case creating, offline, uncertain, preparing, transferring, stopped }
    let chatID: String
    let since: Date
    var phase = Phase.creating
    var created: CloudWorkspaceDocument?
    var shared: Bool?
    enum ShareIssue: String, Codable, Sendable { case model, source }
    var sharedIssue: ShareIssue?
    var submitted = false
    var committed = false
    var keepUnsent: Bool?
    var keptFiles: [ComposerItem]?
    var firstID: String?
    var unreadable: Int?
    var stopCount: String?
    var recoveringFrom: String?
    struct Refusal: Codable, Sendable {
        let code: String
        let repository: String?
        let branch: String?
    }
    var refusal: Refusal?
    var manualRetry: Bool?
    var confirmingAgent: Bool?
    enum End: String, Codable, Sendable { case stopping, cancelled, failed, parked, recoverable }
    var end: End?
    var admitted: Bool?
    var accessIssue: ProjectAccess?

    // Upload progress can change while the owner is away. The words and ordered
    // local file identities, including the slots still being filled, cannot.
    struct DraftCopy: Codable, Equatable, Sendable {
        struct Tile: Codable, Equatable, Sendable {
            let id: String
            let name: String
        }
        let text: ComposerText
        let tiles: [Tile]

        func matches(_ words: ComposerText, _ items: [ComposerItem]) -> Bool {
            text == words && tiles.elementsEqual(items) { tile, item in
                tile.id == item.id && tile.name == item.name && (item.file == nil || item.file == tile.id)
            }
        }
    }
    var staged: DraftCopy?

    func reason(at date: Date) -> String {
        switch phase {
        case .stopped: String(localized: "Waiting for the workspace")
        case .offline: String(localized: "Waiting for connection")
        case .uncertain: String(localized: "Not sure if it was made")
        case .preparing: String(localized: "Preparing the Cloud Computer…")
        default: Self.creating(since: since, at: date)
        }
    }

    static func creating(since: Date?, at date: Date) -> String {
        if let since, date.timeIntervalSince(since) >= 90 { return String(localized: "It takes longer than usual…") }
        return String(localized: "Creating the workspace…")
    }
}

// Stop and the signed transport must agree on which side of the first POST
// they met, even if obtaining a bearer suspended for an arbitrary time.
nonisolated final class WorkspaceSubmission: Sendable {
    private let state = Mutex((closed: false, sent: false))

    func sending() throws {
        try state.withLock {
            guard !$0.closed else { throw CancellationError() }
            $0.sent = true
        }
    }

    func close() -> Bool {
        state.withLock {
            $0.closed = true
            return $0.sent
        }
    }
}

@MainActor @Observable
final class WorkspaceStart: AttachmentComposer {
    let id: String
    private(set) var request: CloudWorkspaceCreateRequest
    private(set) var receipt: NewSessionProjectReceipt
    private(set) var progress: WorkspaceProgress
    private(set) var messages: [PendingMessage]
    private(set) var admitting: [String] = []
    var preview: [String] {
        if messages.isEmpty && progress.phase == .transferring { return admitting }
        return messages.map(\.waitingWords)
    }
    @ObservationIgnored private var editorRevision = 0
    var words: ComposerText { didSet { if words != oldValue { editorRevision += 1; edited() } } }
    var selection: NSRange { didSet { if selection != oldValue { editorRevision += 1 } } }
    var attachments: [DraftAttachment] { didSet { edited() } }
    // The presentation can outlive this screen. Route the picker result as
    // soon as the copy becomes immutable, including during its final save.
    @ObservationIgnored private weak var receivingScope: OrganizationStores?
    var pickerDestination: ComposerModel? {
        guard progress.committed, let chat = destination, let scope = receivingScope,
              scope.authorizes(.chat(chat)), scope.mayWrite(in: chat.workspace),
              !scope.workspaces.isClosed(chat) else { return nil }
        return scope.chats.store(for: chat)?.composer
    }

    private(set) var copyingDraft = false
    var editable: Bool { !copyingDraft && !progress.committed && opened == nil && !returned }
    private func edited() {
        if !progress.committed, !returned { home?.changed() }
    }
    var repository: String { receipt.project?.repositories.first?.repository ?? request.repository }
    var composedText: String { words.string }
    var destination: ChatCacheKey? {
        receipt.workspace.map { ChatCacheKey(workspace: $0, chatID: progress.chatID) }
    }
    var snapshot: NewSessionSnapshot {
        .init(text: composedText, attachments: attachments, waiting: messages, destination: destination,
              receipt: id, attempt: receipt, progress: progress)
    }
    @ObservationIgnored private weak var home: WorkspaceDraft?
    private(set) var flight: Task<Void, Never>?
    @ObservationIgnored private(set) var scheduledCheck: Task<Void, Never>?
    @ObservationIgnored private var failures = 0
    /// Reads in a row without the number that tells a renamed repository.
    @ObservationIgnored private var unnumbered = 0
    private(set) var handing: String?
    private(set) var returned = false
    var presented = false
    var stopWriteFailed = false
    @ObservationIgnored private var submitting: WorkspaceSubmission?
    private var posted = false
    private var admittingFirst = false
    private(set) var opened: ChatCacheKey?
    @ObservationIgnored private var recordingID = UUID()
    private var recording: VoiceInput?
    var dictating: Bool { recording != nil }
    var focused = false

    init?(saved: NewSessionSnapshot, home: WorkspaceDraft) {
        guard let receipt = saved.attempt, let key = receipt.intent.key, let request = receipt.intent.request,
              let progress = saved.progress, !progress.committed, request.isValid, request.organizationId == home.draftOwner?.organizationID,
              saved.receipt == key else { return nil }
        self.home = home
        self.id = key
        self.request = request
        self.receipt = receipt
        var clock = progress
        if clock.firstID == nil { clock.firstID = saved.waiting.first?.id }
        if clock.end == .stopping, clock.submitted, receipt.workspace == nil, request.sourceBranch != nil {
            clock.manualRetry = true
        }
        if clock.manualRetry == true { clock.phase = .uncertain }
        if clock.refusal != nil, clock.shared != true { clock.end = .failed }
        self.progress = clock
        posted = clock.submitted || receipt.workspace != nil
        messages = saved.waiting
        words = ComposerText(saved.text)
        selection = NSRange(location: saved.text.utf16.count, length: 0)
        attachments = saved.attachments
    }

    var canQueue: Bool {
        editable && !dictating && progress.end == nil && receipt.keepingDraft != true && progress.keepUnsent != true
            && (!words.isBlank || attachments.contains { $0.ready != nil }) && attachments.allSatisfy(\.canSend)
    }

    func enqueue() {
        guard canQueue, opened == nil else { return }
        admitting = []
        progress.keepUnsent = nil
        let message = PendingMessage(id: UUID().uuidString.lowercased(), text: composedText, attachments: attachments.compactMap(\.ready))
        messages.append(message)
        if progress.firstID == nil { progress.firstID = message.id }
        words = ComposerText()
        selection = NSRange()
        attachments.removeAll { $0.ready != nil }
        refit()
        home?.changed()
    }

    func remove(_ message: PendingMessage, edit: Bool) {
        guard editable, !edit || message.sharedFiles.isEmpty || progress.keepUnsent == true,
              handing != message.id, let index = messages.firstIndex(of: message) else { return }
        messages.remove(at: index)
        if progress.firstID == message.id { progress.firstID = messages.first?.id }
        if edit {
            if !message.sharedFiles.isEmpty { progress.keptFiles = message.sharedFiles }
            words = ComposerText([message.text, composedText].filter { !$0.isEmpty }.joined(separator: "\n\n"))
            selection = NSRange(location: composedText.utf16.count, length: 0)
            let later = attachments
            attachments = []
            restore(message.attachments)
            attachments += later
            refit()
        }
        home?.changed()
    }

    // Persist the no-send decision before opening the original chat.
    func keepAsDraft(in scope: OrganizationStores) {
        guard active(scope), flight == nil, editable, !dictating, let chat = destination,
              scope.authorizes(.workspace(chat.workspace)), !scope.isViewOnly(chat.workspace),
              progress.end == .parked || (progress.end == nil && receipt.keepingDraft == true && receipt.sessionID == chat.chatID)
        else { return }
        progress.keepUnsent = true
        if progress.end == .parked {
            // This exact chat now owns an unsent copy. A previous agent
            // decision must not block its completion after a relaunch.
            progress.end = nil
            progress.manualRetry = nil
            progress.confirmingAgent = nil
            receipt.correctionWorkspaceID = nil
        }
        home?.changed()
        check(in: scope)
    }

    func invalidate() {
        recording?.cancel()
        recording = nil
        scheduledCheck?.cancel()
        flight?.cancel()
        home = nil
    }

    private func active(_ scope: OrganizationStores) -> Bool {
        !Task.isCancelled && scope.startsActive && scope.newWorkspace === home && scope.canStartWorkspace
            && (progress.shared != true || scope.canReceiveShares)
            && scope.authorizes(.starting(scope.key, id)) && opened == nil && !returned
    }

    private func mayDictate(in scope: OrganizationStores) -> Bool {
        guard editable, scope.newWorkspace === home, scope.canStartWorkspace,
              scope.authorizes(.starting(scope.key, id)) else { return false }
        guard let key = receipt.workspace else { return true }
        return scope.authorizes(.workspace(key)) && (scope.workspaces.document(key) == nil || scope.mayWrite(in: key))
    }

    func dictate(_ voice: VoiceInput, in scope: OrganizationStores) async {
        guard !dictating, scope.startsActive, mayDictate(in: scope) else { return }
        let token = UUID()
        recordingID = token
        recording = voice
        await voice.start()
        if !voice.active, recording === voice, token == recordingID { endRecording(in: scope) }
    }

    func cancelDictation(_ voice: VoiceInput, in scope: OrganizationStores) {
        guard recording === voice else { return }
        voice.cancel()
        endRecording(in: scope)
    }

    // Hold the draft here until recognition finishes, even when the workspace
    // becomes ready while the user is leaving. Done and Back share one result.
    @discardableResult
    func finishDictation(_ voice: VoiceInput, in scope: OrganizationStores) -> Task<Void, Never>? {
        guard recording === voice else { return nil }
        let finishing = voice.phase == .finishing
        guard let result = voice.leave() else {
            if !finishing { endRecording(in: scope) }
            return nil
        }
        let token = recordingID, revision = editorRevision, insertion = selection
        return Task {
            let spoken = await result.value
            guard recording === voice, recordingID == token else { return }
            defer { endRecording(in: scope) }
            guard !spoken.isEmpty, mayDictate(in: scope) else { return }
            let unchanged = revision == editorRevision
            let range = unchanged ? insertion : NSRange(location: composedText.utf16.count, length: 0)
            let edit = ComposerSpeech(spoken, in: words, at: range).edit
            words = edit.text
            if unchanged { selection = NSRange(location: edit.cursor, length: 0) }
            if !attachments.isEmpty { refit() }
        }
    }

    private func endRecording(in scope: OrganizationStores) {
        recording = nil
        guard active(scope) else { return }
        if let refusal = progress.refusal {
            if !presented || refusal.code == "repository_branch_not_found" { returnRefused() }
        } else {
            check(in: scope, automatic: true)
        }
    }

    var canStop: Bool {
        progress.end == nil && progress.keepUnsent != true && progress.refusal == nil && progress.admitted != true && !admittingFirst &&
            editable && !messages.isEmpty && progress.phase != .stopped
    }

    var awaitingDecision: Bool { progress.end != nil && progress.end != .stopping }

    func stop(in scope: OrganizationStores) {
        guard active(scope), canStop, let home,
              receipt.workspace.map({ scope.authorizes(.workspace($0)) && !scope.isViewOnly($0) }) ?? true else { return }
        scheduledCheck?.cancel()
        let pending = flight
        progress.end = .stopping
        if submitting?.close() == true { posted = true }
        progress.submitted = posted
        if posted, destination == nil, request.sourceBranch != nil {
            // Receipt lookup can allocate if the first request never arrived.
            progress.manualRetry = true
            progress.phase = .uncertain
        }
        do {
            try home.recordStop(self)
        } catch {
            stopWriteFailed = true
            home.storageProblem = true
            // Keep the fence in this owner's ordered stream through a scope
            // change. Only a successful write releases the storage warning.
            home.changed()
        }
        pending?.cancel()
        flight = Task {
            await pending?.value
            await home.settled()
            flight = nil
            guard active(scope), !home.storageProblem, progress.end == .stopping else { return }
            check(in: scope, automatic: true)
            await flight?.value
        }
    }

    func recover(in scope: OrganizationStores) {
        guard active(scope), progress.end == .recoverable, flight == nil, let key = receipt.workspace,
              scope.chats.online else { return }
        flight = Task {
            guard let row = await scope.workspaces.creationDetail(key), active(scope), scope.mayWrite(in: key),
                  row.creatorUserId == key.account.accountID, matches(row) != false else { flight = nil; return }
            progress.end = nil
            progress.phase = .creating
            // Record the return to observation before asking once. A capacity
            // wait, lost reply or relaunch only needs exact-ID reads from here.
            if row.state == .known(.failed), row.recoverable == true, row.personStoppedAt == nil {
                progress.recoveringFrom = row.updatedAt
                if (try? await checkpoint(scope)) != nil, scope.mayWrite(in: key),
                   let current = scope.workspaces.document(key), current.updatedAt == row.updatedAt,
                   current.state == .known(.failed), current.recoverable == true, current.personStoppedAt == nil,
                   current.creatorUserId == key.account.accountID, matches(current) != false {
                    do { _ = try await scope.recovery.recoverWorkspace(key) }
                    catch let refusal as CloudRefusal where refusal.status == 409 && refusal.code == "workspace_not_recoverable" {
                        progress.recoveringFrom = nil
                        home?.changed()
                    } catch {
                        // The request may still commit. Keep observing this ID.
                    }
                } else {
                    progress.recoveringFrom = nil
                    home?.changed()
                }
            }
            // Stop owns the replacement task when this one was cancelled.
            guard !Task.isCancelled else { return }
            flight = nil
            check(in: scope)
            await flight?.value
        }
    }

    func wake(in scope: OrganizationStores) {
        guard progress.phase == .stopped, progress.end == nil else { return }
        check(in: scope, waking: true)
    }

    func retry(in scope: OrganizationStores) {
        guard active(scope), flight == nil else { return }
        if progress.refusal != nil, progress.shared != true { returnRefused(); return }
        guard scope.chats.online else { return }
        if progress.shared == true, progress.refusal != nil {
            progress.refusal = nil
            if destination == nil { progress.submitted = false; posted = false }
            home?.changed()
        }
        check(in: scope, refresh: true)
    }

    private func refuse(_ code: String, repository: String?, branch: String?) {
        progress.refusal = .init(code: code, repository: repository, branch: branch)
        progress.phase = .uncertain
        if progress.shared != true { progress.end = .failed }
        home?.changed()
        // Without a seat nothing here can be tapped, so the words go back to the draft at once.
        if !presented || code == "repository_branch_not_found" || Self.seatEnded.contains(code) { returnRefused() }
    }

    static let seatEnded: Set = ["pro_required", "organization_member_on_hold"]

    private func returnRefused() {
        guard progress.shared != true, let refusal = progress.refusal, let home, !dictating,
              !attachments.contains(where: { $0.state == .preparing }) else { return }
        if refusal.code == "repository_branch_not_found" {
            returned = home.reject(self, repository: refusal.repository, branch: refusal.branch)
        } else {
            returned = home.returnFailed(self, code: refusal.code)
        }
    }

    func check(in scope: OrganizationStores, automatic: Bool = false, waking: Bool = false, refresh: Bool = false) {
        scheduledCheck?.cancel()
        guard active(scope), flight == nil, !stopWriteFailed, progress.refusal == nil, !awaitingDecision else { return }
        if progress.end == .stopping && !posted {
            guard home?.storageProblem == false else { return }
            progress.end = .cancelled
            progress.manualRetry = nil
            home?.changed()
            return
        }
        // A delivery decision must never block stopping a known workspace or
        // copying the parked draft. Without an ID, keep the explicit replay fence.
        let needsDecision = receipt.targetIssue != nil || receipt.keepingDraft == true
        var restoringPicker = false
        if progress.end == nil, progress.keepUnsent != true,
           needsDecision || (automatic && (progress.manualRetry == true || receipt.correctionWorkspaceID != nil)) {
            // An actor hint can confirm a Stop while delivery is suspended.
            // It never grants permission to retry or send.
            guard !progress.committed, let key = receipt.workspace else { return }
            if let row = scope.workspaces.document(key) {
                guard row.id == key.workspaceID, row.organizationId == scope.key.organizationID,
                      row.creatorUserId == scope.key.account.accountID else { return }
                if row.state == .known(.failed), row.errorCode == "cloud_create_stopped" {
                    terminal(.cancelled, row: row)
                    return
                }
                if row.personStoppedAt != nil, !messages.isEmpty {
                    if row.state != .known(.creating), row.state != .known(.stopping) {
                        terminal(.parked, row: row)
                        return
                    }
                    progress.end = .stopping
                    home?.changed()
                }
            }
            if progress.end == nil {
                guard !needsDecision, receipt.correctionWorkspaceID == key.workspaceID,
                      scope.workspaces.agentOptions(key)?.value == nil else { return }
                restoringPicker = true
            }
        }
        let stopping = progress.end == .stopping
        let delivering = !stopping && progress.keepUnsent != true
        guard !automatic || restoringPicker || progress.manualRetry != true || (stopping && destination != nil) || progress.committed else { return }
        guard scope.chats.online else {
            if progress.phase != .stopped, progress.manualRetry != true { update(.offline) }
            return
        }
        if delivering, !refresh, let key = receipt.workspace, receipt.correctionWorkspaceID != nil,
           case .options(_) = scope.workspaces.agentOptions(key)?.value { return }
        flight = Task { [self, scope] in
            defer { if !Task.isCancelled { flight = nil } }
            do {
                if delivering, progress.shared == true, !progress.submitted, destination == nil {
                    let picks = receipt.starts?.map(\.start) ?? []
                    if refresh || !scope.newWorkspace.projects.confirmedForShare || scope.shareModels == nil {
                        await scope.refreshSharing(for: picks)
                    }
                    if active(scope), scope.ownsSharedSources(picks, legacy: receipt.project == nil),
                       shareIssue(in: scope) == .source {
                        for pick in picks where scope.workspaces.starts[pick.scope] == nil {
                            guard active(scope), scope.chats.online else { return }
                            await scope.workspaces.starts.load(pick.scope, pulls: false)
                        }
                    }
                    guard active(scope), scope.chats.online else { return }
                    progress.sharedIssue = shareIssue(in: scope)
                    if progress.sharedIssue != nil {
                        update(.uncertain)
                        try await checkpoint(scope)
                        return
                    }
                }
                if delivering, progress.shared != true, !progress.submitted, receipt.project != nil, scope.newWorkspace.projects.rows == nil {
                    await scope.newWorkspace.projects.refresh(in: scope)
                    await scope.newWorkspace.projects.agents.waitForLoad()
                    guard active(scope) else { return }
                }
                if delivering, refresh, receipt.correctionWorkspaceID != nil || progress.confirmingAgent == true,
                   let reader = scope.recovery as? any ProjectReads {
                    let agents = scope.newWorkspace.projects.agents
                    await agents.reload { try await reader.connections(scope.key) }
                    guard active(scope), !agents.missed else { throw SendError.notSaved }
                }
                try await advance(scope, waking: waking, restoringPicker: restoringPicker)
                failures = 0
            } catch {
                guard active(scope) else { return }
                progress.confirmingAgent = nil
                failures = min(failures + 1, 5)
                if !scope.chats.online && progress.manualRetry != true { update(.offline) }
                else if let refusal = error as? CloudRefusal, refusal.status == 409, refusal.code == "cloud_computer_preparing" {
                    update(.preparing)
                } else {
                    update(.uncertain)
                    if let refusal = error as? CloudRefusal, [403, 404].contains(refusal.status) {
                        await scope.recheckMembership()
                    }
                }
            }
            guard active(scope), !awaitingDecision, scope.chats.online, progress.phase != .stopped, progress.refusal == nil,
                  progress.end == .stopping || (receipt.targetIssue == nil && receipt.correctionWorkspaceID == nil),
                  progress.manualRetry != true || (progress.end == .stopping && destination != nil) else { return }
            let delay = scope.startCheckDelay ?? .seconds(failures == 0 ? 3 : min(60, 5 << failures))
            scheduledCheck = Task { [weak self, weak scope] in
                try? await Task.sleep(for: delay)
                guard !Task.isCancelled, let scope else { return }
                self?.scheduledCheck = nil
                self?.check(in: scope, automatic: true)
            }
        }
    }

    private func update(_ phase: WorkspaceProgress.Phase) {
        guard phase != progress.phase else { return }
        progress.phase = phase
        home?.changed()
    }

    private func checkpoint(_ scope: OrganizationStores) async throws {
        guard let home, active(scope) else { throw CancellationError() }
        home.changed()
        await home.settled()
        guard active(scope), scope.chats.online, !home.storageProblem else { throw SendError.notSaved }
    }

    private func advance(_ scope: OrganizationStores, waking: Bool = false, restoringPicker: Bool = false) async throws {
        let workspaces = scope.workspaces
        let replay = progress.submitted
        if receipt.workspace == nil {
            guard progress.keepUnsent != true else { throw SendError.notSaved }
            let fresh = !progress.submitted
            if progress.phase == .offline { update(.creating) }
            // Only an explicit check can replay an uncertain pull for Stop.
            // Its receipt can still exist even when the pull is no longer open.
            if progress.end != .stopping, !(await confirmsPull(in: scope)) { throw SendError.notSaved }
            progress.submitted = true
            do { try await checkpoint(scope) } catch {
                if fresh { progress.submitted = false }
                throw error
            }
            if fresh {
                guard let projects = home?.projects, projects.permits(receipt.choice),
                      (progress.shared == true ? shareIssue(in: scope) == nil : projects.canStart(request, from: receipt.project)) else {
                    progress.submitted = false
                    throw SendError.notSaved
                }
            }
            guard active(scope), scope.chats.online else { throw CancellationError() }
            let attempt = WorkspaceSubmission()
            submitting = attempt
            defer { submitting = nil }
            let reply: CloudWorkspaceCreateReply
            do {
                reply = try await workspaces.submit(receipt.intent, beforePost: attempt.sending)
                posted = true
            } catch {
                let sent = attempt.close()
                let rejection = error as? CloudRefusal
                if fresh && (!sent || (rejection?.status == 409 && rejection?.code == "cloud_computer_preparing")) {
                    // This attempt cannot have inserted a row. Never erase an
                    // earlier uncertain POST on the evidence of a later refusal.
                    posted = false
                    progress.submitted = false
                    home?.changed()
                    throw error
                }
                posted = true
                guard let refusal = rejection else { throw error }
                guard home === scope.newWorkspace, scope.authorizes(.starting(scope.key, id)) else { throw CancellationError() }
                // Pro, the seat, the organization's cloud or the project ended. The server refuses that before it makes
                // anything, and GitHub has no part in it.
                let placeEnded = refusal.status == 403 && Self.seatEnded.contains(refusal.code)
                    || refusal.status == 404 && refusal.code == "not_found"
                let denied = !placeEnded && ([401, 403].contains(refusal.status)
                    || (refusal.status == 404 && refusal.code != "repository_branch_not_found")
                    || ["github_authorization_expired", "github_authorization_changed", "github_authorization_required",
                        "github_connection_required", "github_reconnect_required", "github_refresh_uncertain",
                        "github_installation_required", "github_installation_suspended", "github_app_access_required",
                        "github_sso_required", "actor_changed", "cloud_source_review_required"].contains(refusal.code))
                if denied {
                    let repository = refusal.repository ?? (request.repositories == nil ? request.repository : nil)
                    workspaces.starts.deny(repository)
                    if let project = receipt.project {
                        let named = CloudRefusal(status: refusal.status, code: refusal.code, repository: repository)
                        home?.projects.refused(named, for: project)
                        progress.accessIssue = home?.projects.access(project)
                    }
                }
                // A replay can fail validation while the first POST is still committing.
                let missing = refusal.code == "repository_branch_not_found" && refusal.status == 404
                let rejected = placeEnded || ![403, 404].contains(refusal.status) && [
                    "repository_branch_required", "invalid_request", "repository_not_in_project", "repository_not_installed",
                    "cloud_computer_build_required", "cloud_computer_rebuild_required", "cloud_computer_preparation_failed",
                    "cloud_unavailable", "project_unavailable"
                ].contains(refusal.code)
                if fresh && (missing || rejected) {
                    if progress.end == .stopping {
                        progress.end = .cancelled
                        home?.changed()
                        return
                    }
                    refuse(refusal.code, repository: refusal.repository, branch: refusal.branch)
                    if placeEnded { await scope.recheckMembership() }
                    return
                }
                if denied || missing || rejected {
                    // Authorization can fail on either side of insertion. Only another explicit
                    // check may submit this same intent, even if that check loses its response.
                    progress.manualRetry = true
                    progress.phase = .uncertain
                    home?.changed()
                    await home?.settled()
                }
                throw refusal
            }
            guard home === scope.newWorkspace, scope.authorizes(.starting(scope.key, id)) else { return }
            let confirmed = scope.key.workspace(reply.workspace.id)
            guard receipt.workspace == nil || receipt.workspace == confirmed else { throw ShellError.mismatchedOwner }
            progress.manualRetry = nil
            progress.accessIssue = nil
            progress.created = reply.workspace
            receipt.workspace = confirmed
            if let count = reply.unreadableSubmoduleCount, count > 0 { progress.unreadable = count }
            progress.phase = reply.workspace.preparing == "computer" ? .preparing : .creating
            home?.changed()
        }
        try await checkpoint(scope)
        guard let chat = destination, let row = await workspaces.creationDetail(chat.workspace),
              row.id == chat.workspace.workspaceID, row.organizationId == scope.key.organizationID,
              active(scope), row.creatorUserId == scope.key.account.accountID else { throw SendError.notSaved }
        // Earlier journals can have the exact destination without a copy of the create response.
        if progress.created == nil {
            guard request.sourceBranch == nil || request.sourceBranch == row.branch,
                  request.projectId == nil || request.projectId == row.projectId else { throw ShellError.mismatchedOwner }
            progress.created = row
            progress.manualRetry = nil
            try await checkpoint(scope)
        }
        // Open session is an explicit, unsent recovery. Re-read the exact workspace
        // even on a cold launch, without waking it or applying a different checkout.
        if progress.keepUnsent == true {
            guard progress.end == nil, scope.mayWrite(in: chat.workspace), !dictating,
                  editable || (progress.committed && messages.isEmpty),
                  receipt.sessionID == nil || receipt.sessionID == chat.chatID else { throw SendError.notSaved }
            for message in messages.reversed() { remove(message, edit: true) }
            try await transfer(chat, in: scope, replay: replay)
            return
        }
        guard row.projectId == progress.created?.projectId, row.branch == progress.created?.branch else {
            throw ShellError.mismatchedOwner
        }
        if row.state == .known(.failed), progress.admitted != true, !progress.committed {
            // Detail can see the previous failure while recovery still holds
            // the row lock. Keep polling, including when Stop is waiting.
            if progress.recoveringFrom == row.updatedAt, row.personStoppedAt == nil,
               row.errorCode != "cloud_create_stopped", !abandonedBeforeProvisioning(row) {
                update(.creating)
                return
            }
            progress.recoveringFrom = nil
            if row.errorCode == "cloud_create_stopped" {
                terminal(.cancelled, row: row)
            } else if abandonedBeforeProvisioning(row) {
                terminal(.failed, row: row)
            } else if progress.end == .stopping || row.personStoppedAt != nil {
                terminal(.parked, row: row)
            } else if row.recoverable != true {
                terminal(.failed, row: row)
            } else {
                terminal(.recoverable, row: row)
            }
            return
        }
        guard scope.mayWrite(in: chat.workspace), scope.chats.online else { throw SendError.notSaved }
        if progress.end == nil, row.personStoppedAt != nil, !messages.isEmpty {
            if row.state == .known(.creating) || row.state == .known(.stopping) {
                progress.end = .stopping
                try await checkpoint(scope)
            } else {
                terminal(.parked, row: row)
                return
            }
        }
        if progress.end == .stopping {
            if row.state == .known(.stopped) { terminal(.parked, row: row); return }
            if row.state == .known(.stopping) { return }
            guard [.known(.creating), .known(.starting), .known(.running)].contains(row.state) else {
                throw SendError.notSaved
            }
            try await stopAndRead(chat.workspace, in: scope)
            return
        }
        if restoringPicker {
            // Rebuild the choices on a cold launch, even if the original agent
            // is available again. Only the person can resume delivery.
            guard row.state == .known(.running), row.sourcePending != true, matches(row) == true else { return }
            await workspaces.loadAgentOptions(chat.workspace)
            return
        }
        if row.state != .known(.running) || row.sourcePending == true { progress.confirmingAgent = nil }
        if row.state == .known(.stopped) {
            update(.stopped)
            guard waking, scope.chats.online, matches(row) != false,
                  try await workspaces.start(chat.workspace), active(scope) else { return }
            try await advance(scope)
            return
        }
        guard row.state == .known(.running), row.sourcePending != true else {
            guard row.state == .known(.creating) || row.state == .known(.starting) || row.sourcePending == true else {
                throw SendError.notSaved
            }
            update(row.preparing == "computer" ? .preparing : .creating)
            return
        }
        guard let held = matches(row) else {
            // The first report of the checkout brings the number, seconds after the start. A repository that couldn't be
            // prepared never reports.
            unnumbered += 1
            guard unnumbered <= 20 else { throw SendError.notSaved }
            update(.creating)
            return
        }
        unnumbered = 0
        guard held else { throw SendError.notSaved }
        try await transfer(chat, in: scope, replay: replay)
    }

    /// Overrides may omit repositories whose default is unknown. The frozen project
    /// determines membership and order, including on the first successful POST.
    /// Nil while the workspace can't tell yet.
    private func matches(_ row: CloudWorkspaceDocument) -> Bool? {
        let selections = receipt.starts ?? []
        guard let created = progress.created else { return false }
        guard let held = receipt.isHeld(by: row, created: created) else { return nil }
        guard held, request.projectId == nil || row.projectId == request.projectId,
              progress.shared != true || selections.allSatisfy({ $0.scope.projectID == nil || $0.scope.projectID == row.projectId }),
              request.sourceBranch == nil || row.sourceExisting != false else { return false }
        for (index, name) in receipt.picked.map(\.name).enumerated() {
            let source = row.repositories?[index]
            let specified = request.repositories?.first { $0.repository == name }?.baseBranch
            let selected = selections.first { $0.scope.repository == name }
            let base = specified ?? request.baseBranch ?? selected?.defaultBranch ?? receipt.project?.repositories[index].defaultBranch
            guard (source?.branch ?? row.branch) == created.branch,
                  index != 0 || (source?.baseBranch ?? row.baseBranch) == created.baseBranch,
                  base == nil || base == (source?.baseBranch ?? row.baseBranch) else { return false }
        }
        return true
    }

    private func confirmsPull(in scope: OrganizationStores) async -> Bool {
        let result = await scope.workspaces.starts.confirmation(request, starts: receipt.starts ?? [])
        guard active(scope), scope.chats.online else { return false }
        let authorized = destination.map { scope.mayWrite(in: $0.workspace) } ?? true
        if authorized, result == .confirmed {
            if destination != nil { progress.manualRetry = nil }
            return true
        }
        // A missing pull cannot tell us whether an earlier POST committed. In that
        // gap the only safe action is another check of the original selection.
        if authorized, result == .absent, !progress.submitted || destination != nil {
            receipt.keepingDraft = true
            receipt.sessionID = destination?.chatID
        }
        progress.manualRetry = true
        progress.phase = .uncertain
        home?.changed()
        await home?.settled()
        return false
    }

    var startNotice: NewSessionStartNotice? {
        guard progress.end == nil, progress.accessIssue == nil else { return nil }
        let number = receipt.starts?.first?.start.pullNumber
        if let number, receipt.keepingDraft == true {
            if destination != nil {
                return progress.keepUnsent == true ? .unchecked(number) : .kept(number)
            }
            if !progress.submitted { return .closed(number) }
        }
        if progress.keepUnsent == true { return nil }
        if let issue = receipt.targetIssue {
            return .target((receipt.starts?.count ?? 0) > 1 ? issue.scope.repository.repositoryName : nil)
        }
        if let number, progress.phase == .uncertain, progress.confirmingAgent != true, receipt.correctionWorkspaceID == nil {
            return .unchecked(number)
        }
        return nil
    }

    // Only a never-posted start can change its source. Pin the replacement under
    // the same local identity and wait for an explicit check before submitting.
    func replaceSource(_ pick: NewSessionStart, in scope: OrganizationStores) {
        guard active(scope), flight == nil, !progress.submitted, destination == nil,
              case .closed = startNotice, receipt.starts?.count == 1, let original = receipt.starts?.first,
              original.scope == pick.scope, pick.scope.repository == request.repository else { return }
        let selection = NewSessionStartSelection(start: pick, defaultBranch: original.defaultBranch)
        guard let plan = selection.plan(scope.workspaces.starts, single: true, verify: true) else { return }
        let next = CloudWorkspaceCreateRequest(organizationId: request.organizationId, repository: request.repository,
                                               baseBranch: plan.baseBranch, projectId: request.projectId, sourceBranch: plan.sourceBranch)
        guard next.isValid else { return }
        var pinned = CloudCreateIntent()
        _ = pinned.key(for: next) { id }
        guard pinned.body != nil else { return }
        request = next
        receipt = NewSessionProjectReceipt(pinned, project: receipt.project, branch: next.sourceBranch ?? next.baseBranch,
                                           agentName: receipt.agentName, choice: receipt.choice)
        receipt.starts = [selection]
        progress.manualRetry = true
        progress.phase = .uncertain
        home?.changed()
    }

    var targetIssue: NewSessionStartSelection? {
        guard let issue = receipt.targetIssue, let observed = receipt.targets?[issue.scope.repository]?.observed else {
            return receipt.targetIssue
        }
        return .init(start: issue.start.merging(into: observed), defaultBranch: issue.defaultBranch)
    }

    func replaceTarget(_ pick: NewSessionStart) {
        guard case .target = startNotice, flight == nil, pick.scope == targetIssue?.scope, let next = pick.destination,
              pick.scope.accepts(next), next != request.sourceBranch else { return }
        if let old = receipt.targets?[pick.scope.repository] {
            guard let corrected = old.corrected(to: next) else { return }
            receipt.targets?[pick.scope.repository] = corrected
        }
        if receipt.replacements == nil { receipt.replacements = [:] }
        receipt.replacements?[pick.scope.repository] = next
        receipt.targetIssue = nil
        progress.manualRetry = true
        update(.uncertain)
        home?.changed()
    }

    private func shareIssue(in scope: OrganizationStores) -> WorkspaceProgress.ShareIssue? {
        let picks = receipt.starts?.map(\.start) ?? []
        guard scope.ownsSharedSources(picks, legacy: receipt.project == nil) else { return .source }
        guard let choice = receipt.choice, scope.shareModels?.sharedChoice(choice) != nil else { return .model }
        guard let options = scope.shareOptions, let project = options.projects.first(where: {
            $0.sources.map(\.id) == picks.map(\.scope)
        }), options.permits(project, starts: picks, choice: choice) else { return .source }
        return nil
    }

    func replaceAgent(_ choice: AgentChoice, in scope: OrganizationStores) {
        if progress.shared == true, destination == nil {
            guard active(scope), flight == nil, progress.end == nil, progress.keepUnsent != true,
                  progress.sharedIssue == .model,
                  let models = scope.shareModels, var next = models.choice(preferring: choice),
                  choice.agent == next.agent, choice.model.isEmpty || choice.model == next.model,
                  let agent = models.agent(next.agent) else { return }
            next.permissionMode = ""
            receipt = receipt.replacingAgent(with: next, name: AgentNames.product(agentID: agent.id, name: agent.name))
            progress.sharedIssue = nil
            progress.manualRetry = true
            home?.changed()
            return
        }
        guard active(scope), flight == nil, progress.end == nil, progress.keepUnsent != true,
              let workspace = receipt.workspace, scope.mayWrite(in: workspace),
              receipt.correctionWorkspaceID == workspace.workspaceID,
              case .options(let options) = scope.workspaces.agentOptions(workspace)?.value,
              options.workspaceId == workspace.workspaceID,
              let next = options.requested(choice, keeping: nil), options.missing(agent: next.agent, model: next.model) == nil,
              let agent = options.agent(next.agent), scope.newWorkspace.projects.permits(next) else { return }
        receipt = receipt.replacingAgent(with: next, name: AgentNames.product(agentID: next.agent, name: agent.name))
        receipt.correctionWorkspaceID = nil
        progress.confirmingAgent = true
        progress.manualRetry = true
        update(.uncertain)
        home?.changed()
    }
}

extension WorkspaceStart {
    private func transfer(_ chat: ChatCacheKey, in scope: OrganizationStores, replay: Bool) async throws {
        let workspaces = scope.workspaces
        func allowed() -> Bool {
            guard active(scope), progress.end == nil, scope.chats.online, scope.mayWrite(in: chat.workspace),
                  scope.chats.mayDispatch(chat.workspace), !workspaces.isClosed(chat),
                  workspaces.sessions(in: chat.workspace)?.value?.chatDeletions.contains(chat.chatID) != true,
                  let row = workspaces.document(chat.workspace), row.creatorUserId == scope.key.account.accountID else { return false }
            return messages.isEmpty || (row.state == .known(.running) && row.sourcePending != true && row.personStoppedAt == nil)
        }
        guard allowed(), workspaces.registerCreated(chat), let store = scope.chats.store(for: chat) else { throw SendError.notSaved }
        if progress.committed {
            await store.composer.load()
            guard allowed(), progress.committed else { return }
            opened = chat
            home?.retire(self, store: store)
            return
        }
        if progress.keepUnsent == true {
            guard messages.isEmpty else { throw SendError.notSaved }
            if store.picked == nil { store.picked = receipt.choice }
            await store.composer.load()
            try await reclaimDraft(store.composer, allowed: allowed)
            try await saveDraft(chat, store: store, allowed: allowed, scope: scope)
            return
        }
        if progress.phase != .uncertain { update(.transferring) }
        if workspaces.agentOptions(chat.workspace)?.loading != true {
            await workspaces.loadAgentOptions(chat.workspace, again: true)
        }
        while let read = workspaces.agentOptions(chat.workspace), read.loading { await read.waitForLoad() }
        guard allowed(), let resource = workspaces.agentOptions(chat.workspace), !resource.missed,
              let read = resource.value else { throw SendError.notSaved }

        let projects = scope.newWorkspace.projects
        progress.confirmingAgent = nil
        if progress.shared == true {
            guard let reader = scope.recovery as? any ProjectReads else { throw SendError.notSaved }
            await projects.agents.reload { try await reader.connections(scope.key) }
            guard allowed(), !projects.agents.missed, projects.agents.value != nil else { throw SendError.notSaved }
        }
        var choice = receipt.choice
        switch read {
        case .options(let options):
            guard options.workspaceId == chat.workspace.workspaceID else { throw SendError.notSaved }
            let available = projects.agents.value?.options(using: options) ?? options
            choice = progress.shared == true ? available.sharedChoice(choice) : available.requested(choice, keeping: nil)
            guard let choice, available.missing(agent: choice.agent, model: choice.model) == nil,
                  projects.permits(choice) else {
                receipt.correctionWorkspaceID = chat.workspace.workspaceID
                progress.manualRetry = true
                update(.uncertain)
                try await checkpoint(scope)
                return
            }
            receipt.correctionWorkspaceID = nil
        case .notServed:
            if progress.shared == true {
                receipt.correctionWorkspaceID = chat.workspace.workspaceID
                update(.uncertain)
                try await checkpoint(scope)
                return
            }
            if choice == nil { choice = AgentChoice(agent: CloudAgentID.claude.rawValue, model: "", permissionMode: "") }
        }
        guard projects.permits(choice), choice != nil, receipt.correctionWorkspaceID == nil else { throw SendError.notSaved }
        store.picked = choice
        await store.sender.load()
        await store.composer.load()
        guard store.sender.loaded, allowed() else { throw SendError.notSaved }
        try await reclaimDraft(store.composer, allowed: allowed)
        if replay || request.sourceBranch != nil || receipt.starts?.contains(where: { $0.start.destination != nil }) == true {
            guard let created = progress.created else { throw SendError.notSaved }
            let handoff = NewSessionStartHandoff(scope: scope, workspace: chat.workspace, created: created, key: id, receipt: receipt) {
                allowed()
            } save: { target, issue in
                guard self.active(scope) else { return false }
                if let target {
                    if self.receipt.targets == nil { self.receipt.targets = [:] }
                    self.receipt.targets?[target.key.scope.repository] = target
                }
                if issue != nil || self.receipt.targetIssue?.scope == target?.key.scope {
                    self.receipt.targetIssue = issue
                }
                do { try await self.checkpoint(scope); return true } catch { return false }
            }
            try await handoff.prepare()
        }
        guard await confirmsPull(in: scope), allowed(), let latest = workspaces.document(chat.workspace),
              latest.state == .known(.running), latest.sourcePending != true, matches(latest) == true else { throw SendError.notSaved }
        update(.transferring)
        if !messages.isEmpty, progress.stopCount == nil {
            guard let count = await store.sender.readStopCount(), allowed() else { throw SendError.notSaved }
            progress.stopCount = count
        }
        if !messages.isEmpty {
            // A Stop before the count read is already included in that count.
            // Read its durable timestamp too. Later stops invalidate this count.
            guard let row = await workspaces.creationDetail(chat.workspace), active(scope), progress.end == nil,
                  row.creatorUserId == chat.workspace.account.accountID, matches(row) == true else { throw SendError.notSaved }
            if row.personStoppedAt != nil {
                terminal(.parked, row: row)
                return
            }
            guard allowed() else { throw SendError.notSaved }
        }
        while let message = messages.first {
            guard let count = progress.stopCount else { throw SendError.notSaved }
            store.sender.adoptStopCountIfUnknown(count, for: chat)
            handing = message.id
            defer { handing = nil; admittingFirst = false }
            try await checkpoint(scope)
            try await store.saveStart(StartNotice(chatID: chat.chatID, unreadable: progress.unreadable, firstID: progress.firstID))
            await workspaces.hintsRead()
            guard allowed(), resource === workspaces.agentOptions(chat.workspace), projects.permits(choice),
                  !store.sender.queue.isFull, let options = store.sendOptions(read),
                  progress.shared != true || options == choice.flatMap({ SendOptions($0) }) else { throw SendError.notSaved }
            if message.attachments.isEmpty && message.sharedFiles.isEmpty {
                admittingFirst = true
                try await store.sender.send(SendContent(sent: message.text, attachments: []), options: options, id: message.id,
                                            initialStopCount: count)
            } else {
                var upload = try await store.composer.stage(message, options: options)
                upload.stopCountAtTap = count
                await workspaces.hintsRead()
                guard allowed(), resource === workspaces.agentOptions(chat.workspace), projects.permits(choice) else {
                    throw SendError.notSaved
                }
                admittingFirst = true
                try await store.sender.enqueue(upload)
                store.composer.admitted(upload)
                await store.composer.resumeFiles(upload.items)
                store.sender.filesQueued()
            }
            progress.admitted = true
            #if DEBUG
            if let probe = (scope.recovery as? CreationReplies)?.probe {
                await probe.stopAfterTransfer(message.id, store: store)
            }
            #endif
            if messages.count == 1 { admitting = preview }
            messages.removeFirst()
            home?.changed()
        }
        try await saveDraft(chat, store: store, allowed: allowed, scope: scope)
    }

    // Only this uncommitted start could have written the recorded copy. If an
    // independent edit arrived, leave both drafts alone. Detach before a later
    // send can take ownership of the same files in its queue.
    private func reclaimDraft(_ composer: ComposerModel, allowed: () -> Bool) async throws {
        guard let staged = progress.staged else { return }
        await composer.settled()
        let previous = try await composer.files.draft(composer.key)
        guard allowed(), !composer.isChanging, !composer.isLeaving,
              previous.map({ staged.matches($0.text, $0.items) }) ?? true,
              composer.isEmpty || staged.matches(composer.text, composer.items) else { throw SendError.notSaved }
        if !composer.isEmpty {
            composer.text = ComposerText()
            for item in composer.items { composer.remove(item.id) }
            await composer.settled()
            guard allowed(), composer.isEmpty, !composer.isChanging else { throw SendError.notSaved }
            try await composer.keepAsDraft([])
        }
        guard try await composer.files.draft(composer.key) == nil, allowed(), composer.isEmpty else {
            throw SendError.notSaved
        }
        progress.staged = nil
        home?.changed()
    }

    private func saveDraft(_ chat: ChatCacheKey, store: ChatStore, allowed: () -> Bool, scope: OrganizationStores) async throws {
        guard allowed(), !attachments.contains(where: { $0.state == .preparing }), !dictating else { return }
        try await store.saveStart(StartNotice(chatID: chat.chatID, unreadable: progress.unreadable, firstID: progress.firstID))
        guard allowed(), messages.isEmpty else { return }
        let composer = store.composer
        guard !composer.isChanging, !dictating, !attachments.contains(where: { $0.state == .preparing }) else { return }
        copyingDraft = true
        defer { copyingDraft = false }
        let original = words
        let text = words.isBlank ? ComposerText() : words, tiles = attachments
        let caret = text.isBlank ? NSRange() : selection
        let shared = progress.keptFiles ?? []
        let first = shared.map { WorkspaceProgress.DraftCopy.Tile(id: $0.id, name: $0.name) }
        let next = WorkspaceProgress.DraftCopy(text: text, tiles: first + tiles.map { .init(id: $0.id, name: $0.name) })
        // Persist ownership before publishing any part of the copy. A previous
        // version could have finished copying without recording the handoff.
        func checkDestination() async throws {
            let previous = try await composer.files.draft(chat)
            guard allowed(), !dictating, words == original, attachments == tiles, !composer.isChanging, !composer.isLeaving,
                  composer.isEmpty || next.matches(composer.text, composer.items),
                  previous.map({ next.matches($0.text, $0.items) }) ?? true else { throw SendError.notSaved }
        }
        try await checkDestination()
        if !text.isBlank || !tiles.isEmpty || !shared.isEmpty {
            progress.staged = next
            try await checkpoint(scope)
            try await checkDestination()
        }
        // A parked share stays private until the exact destination can keep its unsent copy.
        for item in shared {
            try await composer.files.stageSharedFile(item, in: chat)
            try await checkDestination()
        }
        for item in shared where !composer.items.contains(where: { $0.id == item.id }) {
            guard composer.hold(item) else { throw SendError.notSaved }
        }
        composer.text = text
        composer.selection = caret
        // Reserve every slot synchronously, before the first file write can suspend.
        for tile in tiles where !composer.items.contains(where: { $0.id == tile.id }) {
            let slot = DraftAttachment(id: tile.id, name: tile.name, state: .preparing)
            composer.add("", [tile.prepared == nil ? tile : slot])
        }
        for tile in tiles where !composer.items.contains(where: { $0.id == tile.id && $0.file != nil }) {
            guard allowed() else { throw SendError.notSaved }
            if let file = tile.prepared { await composer.bring(file) }
        }
        await composer.settled()
        guard allowed(), !dictating, words == original, composer.text == text, tiles == attachments, messages.isEmpty else { return }
        try await composer.keepAsDraft([])
        let draft = try await composer.files.draft(chat)
        guard allowed(), !dictating, words == original, composer.text == text, tiles == attachments, messages.isEmpty else { return }
        guard next.matches(draft?.text ?? ComposerText(), draft?.items ?? []),
              shared.allSatisfy({ item in draft?.items.contains { $0.id == item.id && $0.file == item.id } == true }),
              tiles.allSatisfy({ tile in draft?.items.contains { $0.id == tile.id && (tile.prepared == nil || $0.file == tile.id) } == true })
        else { throw SendError.notSaved }
        // Commit the ownership change before exposing an editable chat. An interrupted cleanup
        // must never copy this draft back over edits made there on a later launch.
        receivingScope = scope
        progress.committed = true
        try await checkpoint(scope)
        guard allowed() else { return }
        composer.selection = caret
        opened = chat
        home?.retire(self, store: store)
    }
}

nonisolated struct StartNotice: Codable, Sendable, Equatable {
    let chatID: String
    let unreadable: Int?
    var firstID: String?

    var line: String? {
        guard let count = unreadable, count > 0 else { return nil }
        return count == 1 ? String(localized: "Skipped 1 submodule it can’t read")
            : String(localized: "Skipped \(count) submodules it can’t read")
    }
}

extension WorkspaceStart {
    private func abandonedBeforeProvisioning(_ row: CloudWorkspaceDocument) -> Bool {
        row.sourcePending == true || (row.boatSandboxId == nil && [
            "cloud_computer_preparation_failed", "cloud_creator_access_lost", "cloud_create_archived"
        ].contains(row.errorCode ?? ""))
    }

    private func terminal(_ end: WorkspaceProgress.End, row: CloudWorkspaceDocument) {
        if end == .cancelled || (end == .failed && abandonedBeforeProvisioning(row)) {
            home?.abandoned.insert(row.id)
        }
        if end == .failed {
            refuse(row.errorCode ?? "workspace_failed", repository: row.repository,
                   branch: row.sourceExisting == true ? row.branch : row.baseBranch)
        } else {
            progress.end = end
            home?.changed()
        }
    }

    private func stopAndRead(_ key: ChatCacheKey.Workspace, in scope: OrganizationStores) async throws {
        try await checkpoint(scope)
        guard scope.mayWrite(in: key), scope.authorizes(.workspace(key)), progress.end == .stopping,
              let current = scope.workspaces.document(key), current.creatorUserId == key.account.accountID,
              current.projectId == progress.created?.projectId, current.branch == progress.created?.branch,
              [.known(.creating), .known(.starting), .known(.running)].contains(current.state) else {
            throw SendError.notSaved
        }
        // A lost reply can conceal a completed stop. An unchanged 200 can still
        // mean an allocation is waiting for a machine and needs another Stop.
        do {
            let result = try await scope.recovery.stopWorkspace(key)
            guard result.workspace.id == key.workspaceID, result.workspace.organizationId == key.organizationID else {
                throw ShellError.mismatchedOwner
            }
        } catch {
            guard active(scope), scope.chats.online else { throw error }
            if let refusal = error as? CloudRefusal, [403, 404].contains(refusal.status) {
                await scope.recheckMembership()
            }
        }
        guard active(scope), scope.chats.online, let row = await scope.workspaces.creationDetail(key),
              active(scope), row.creatorUserId == key.account.accountID, row.projectId == progress.created?.projectId,
              row.branch == progress.created?.branch, progress.end == .stopping else {
            throw SendError.notSaved
        }
        if row.state == .known(.failed), row.errorCode == "cloud_create_stopped" {
            terminal(.cancelled, row: row)
        } else if row.state == .known(.failed), abandonedBeforeProvisioning(row) {
            terminal(.failed, row: row)
        } else if row.state == .known(.stopped) || row.state == .known(.failed) {
            terminal(.parked, row: row)
        } else {
            update(.uncertain)
        }
    }
}
