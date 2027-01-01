#if DEBUG
import Foundation
import Observation
import SwiftUI
import UIKit
import ZerosCore

@MainActor func prepareSessionPaste() {
    let arguments = ProcessInfo.processInfo.arguments
    guard arguments.contains("-fixture-account"), arguments.contains("-fixture-new-paste") else { return }
    UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image {
        UIColor.systemOrange.setFill()
        $0.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
    }
}

/// Hold two successive encoded records just before the cache writes them. The second
/// stop exposes the live editor after the older save has completed on the main actor.
@MainActor @Observable final class NewSessionTyping {
    nonisolated static let enabled = {
        let args = ProcessInfo.processInfo.arguments
        return args.contains("-fixture-account") && args.contains("-fixture-new-typing")
    }()
    static let shared = enabled ? NewSessionTyping() : nil

    @ObservationIgnored weak var input: ComposerTextInput?
    @ObservationIgnored private weak var draft: WorkspaceDraft?
    private var owner: OrganizationKey?
    private var write: CheckedContinuation<Void, Never>?
    private var photo: CheckedContinuation<Void, Never>?
    private(set) var phase = "idle"
    private var reads = 0
    private(set) var measurement = "measure"

    func measure() {
        guard let input else { measurement = "missing"; return }
        reads += 1
        let selection = input.selectedRange
        measurement = "\(selection.location) \(selection.length) \(input.style.line) \(input.bounds.height) "
            + "\(input.contentOffset.y) \(input.isScrollEnabled ? 1 : 0) \(reads)"
        guard input.textStorage.string.contains("\n"), let layout = input.textLayoutManager else { return }
        let offset = input.contentOffset.y
        let inset = input.textContainerInset.top
        var rows = " \(input.caretRect(for: input.endOfDocument).midY - offset)"
        layout.enumerateTextLayoutFragments(from: nil, options: [.ensuresLayout]) { fragment in
            let origin = fragment.layoutFragmentFrame.minY + inset - offset
            for line in fragment.textLineFragments where line.characterRange.length > 0 {
                let rect = line.typographicBounds
                rows += " \(origin + rect.minY) \(origin + rect.maxY)"
            }
            return true
        }
        measurement += rows
    }

    func beforeWrite(_ key: OrganizationKey) async {
        guard owner == key, phase == "armed" || phase == "finishing" else { return }
        await withCheckedContinuation {
            write = $0
            phase = phase == "armed" ? "saving" : "writing edits"
        }
    }

    func beforeImport(_ composer: any AttachmentComposer) async {
        guard composer === draft, phase == "saving" else { return }
        await withCheckedContinuation {
            photo = $0
            phase = "importing"
        }
    }

    func advance(_ scope: OrganizationStores) {
        let current = scope.newWorkspace
        switch phase {
        case "idle":
            draft = current
            owner = scope.key
            phase = "arming"
            Task {
                await current.settled()
                if phase == "arming" { phase = "armed" }
            }
        case "importing":
            phase = "saving"
            photo?.resume()
            photo = nil
        case "saving":
            phase = "finishing"
            write?.resume()
            write = nil
        case "writing edits":
            phase = "flushing"
            write?.resume()
            write = nil
            Task {
                await current.settled()
                if phase == "flushing" { phase = current.storageProblem ? "failed" : "saved" }
            }
        default: break
        }
    }

    func leave() {
        phase = "idle"
        owner = nil
        draft = nil
        write?.resume()
        write = nil
        photo?.resume()
        photo = nil
    }
}

/// Query the live responder without a tap that could dismiss a selection or change keyboards.
private struct NewSessionPasteStatus: UIViewRepresentable {
    final class Status: UIView {
        override var accessibilityLabel: String? {
            get {
                guard let input = NewSessionTyping.shared?.input else { return "missing" }
                let range = input.selectedRange
                let board = UIPasteboard.general
                let contents: String
                if board.hasImages { contents = "photo" }
                else if board.string == input.textStorage.string,
                        board.data(forPasteboardType: ComposerText.clipType) != nil { contents = "copied" }
                else { contents = "other" }
                let focus = input.isFirstResponder ? "focused" : "inactive"
                return "\(focus) \(range.location) \(range.length) \(contents)"
            }
            set {}
        }
    }

    func makeUIView(context: Context) -> Status {
        let view = Status(frame: .zero)
        view.isAccessibilityElement = true
        view.accessibilityIdentifier = "new-session-paste-status"
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Status, context: Context) {}
}

struct NewSessionTypingControls: View {
    let probe: NewSessionTyping
    let scope: OrganizationStores

    var body: some View {
        HStack {
            Button { probe.advance(scope) } label: { target }
                .accessibilityIdentifier("new-session-write")
                .accessibilityLabel(Text(verbatim: probe.phase))
            Button(action: probe.measure) { target }
                .accessibilityIdentifier("new-session-measure")
                .accessibilityLabel(Text(verbatim: probe.measurement))
            if ProcessInfo.processInfo.arguments.contains("-fixture-new-paste") {
                NewSessionPasteStatus().frame(width: 1, height: 1)
            }
        }
        .buttonStyle(.plain)
        .onDisappear { probe.leave() }
    }

    private var target: some View { Color.clear.frame(width: 44, height: 44).contentShape(Rectangle()) }
}

/// Only in the relaunch fixture. Record every transport result, even a repeated or refused post.
@MainActor @Observable final class TransferProbe {
    private let file: URL
    private(set) var report: String

    init?() {
        let args = ProcessInfo.processInfo.arguments
        guard args.contains("-fixture-account"), args.contains("-fixture-new-transfer"),
              let suite = FixtureTransport.openingCache else { return nil }
        let url = URL.applicationSupportDirectory.appending(path: suite + ".transfer")
        file = url
        report = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
    }

    func observe(_ outcome: CloudSendOutcome) {
        if case .accepted(let receipt) = outcome { record(report + " " + receipt.userMessageId) }
        else { record(report + " refused") }
    }

    private func record(_ value: String) {
        do {
            try value.write(to: file, atomically: true, encoding: .utf8)
            report = value
        } catch { report = "recording failed" }
    }

    /// Leave the origin untouched while the fixture server completes its turn and the real queue forgets it.
    func stopAfterTransfer(_ id: String, store: ChatStore) async {
        await store.sender.posting?.value
        await store.sender.refreshDelivered()
        let queue = store.sender.queue
        guard queue.entries.isEmpty, queue.unsettled.isEmpty, queue.delivered == nil else { return }
        record("completed " + id + report)
        while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
    }
}

actor CreationReplies: ShellTransport {
    let server: FixtureTransport
    private(set) var posts: [Data] = []
    private(set) var creates: [(CloudWorkspaceCreateRequest, String)] = []
    private var uploadGate: AsyncStream<Void>?
    func holdUploads(until gate: AsyncStream<Void>) { uploadGate = gate }
    func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket {
        guard let uploadGate else { return try await server.openBridge(key) }
        for await _ in uploadGate {}
        return SessionSampleBridge(SessionSample(uploads: FixtureAttachments()))
    }

    private var membership: CloudMeResponse?
    func serve(_ identity: CloudMeResponse) { membership = identity }
    private var atCreate = false
    private var action: (@MainActor @Sendable () async -> Void)?
    private var disconnected: CloudAgentID?
    private var noModels = false
    func offerNoModels() { noModels = true }
    private let removeOnCreate: Bool

    nonisolated let probe: TransferProbe?

    init(_ server: FixtureTransport, probe: TransferProbe? = nil, removeOnCreate: Bool = false) {
        self.removeOnCreate = removeOnCreate
        self.server = server
        self.probe = probe
    }
    func interrupt(atCreate: Bool, action: @escaping @MainActor @Sendable () async -> Void) {
        self.atCreate = atCreate
        self.action = action
    }
    func disconnect() { disconnected = .codex }

    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        creates.append((request, key))
        let response = try await server.createWorkspace(owner, request, key: key)
        if removeOnCreate { disconnected = .codex }
        if atCreate { await action?() }
        return response
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? {
        if !atCreate { await action?() }
        if noModels { return try FixtureTransport.fieldOptions(key.workspaceID, scenario: "empty") }
        return try await server.agentOptions(key, disconnected: disconnected)
    }
    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        try await server.range(key, request: request)
    }
    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        try await server.since(key, revision: revision)
    }
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await server.detail(key) }
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await server.repositories(owner) }
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse {
        if let membership { return membership }
        return try await server.identity(for: account)
    }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        try await server.workspaces(owner, query: query)
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        try await server.sessions(workspace)
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        try await server.prompts(key, query: query)
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        posts.append(body)
        let outcome = await server.send(key, body: body)
        if let probe { await probe.observe(outcome) }
        return outcome
    }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        try await server.stop(key, stop)
    }
}
#endif
