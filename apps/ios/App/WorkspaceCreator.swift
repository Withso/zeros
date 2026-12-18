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

    var message: LocalizedStringKey {
        switch self {
        case .unreachable: return "Couldn’t reach Zeros. Your message is still here. Try again."
        case .notSaved: return "Couldn’t use this iPhone’s storage, so nothing was sent. Try again."
        case .noSession: return "The workspace was created, but your message wasn’t sent. Open it from Home."
        case .unsent: return "The workspace was created, but your message wasn’t sent yet. Open the session to send it."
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

/// A new cloud workspace and its first message, kept while you move around the app, as a chat keeps its draft.
@MainActor @Observable
final class WorkspaceDraft: AttachmentComposer {
    private(set) var repository: RepositoryChoice?
    /// The picked base branch. Nil starts from the branch the Cloud Computer installed, as on the Mac.
    var branch: String?
    var text = ""
    /// Photos and files for the first message. Kept only in memory, like a chat's.
    var attachments: [DraftAttachment] = []
    var picked: AgentChoice?
    private(set) var creating = false
    var failure: CreateFailure?
    /// A first message that couldn't be sent, kept here until you open its session: that session isn't listed
    /// anywhere until a message creates it, and its own store may be let go meanwhile.
    private(set) var unsent: (chat: ChatCacheKey, message: String, attachments: [PromptAttachment])?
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

    /// A repository, and text or a photo or file that is ready; nothing still preparing or unreadable.
    var canCreate: Bool {
        let content = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachments.contains { $0.ready != nil }
        return repository != nil && content && attachments.allSatisfy(\.canSend) && !creating
    }

    func choose(_ choice: RepositoryChoice) {
        if repository?.id != choice.id { branch = nil }
        repository = choice
    }

    /// Creates the workspace, starts a session in it and saves the message there to send. Returns that session.
    /// The message stays here until the workspace exists, then moves to the session's own durable queue.
    func create(in scope: OrganizationStores) async -> ChatCacheKey? {
        guard canCreate, let repository else { return nil }
        let request = CloudWorkspaceCreateRequest(organizationId: scope.key.organizationID, repository: repository.repository,
                                                  baseBranch: branch)
        guard request.isValid else {
            failure = .refused("invalid_request")
            return nil
        }
        // What was sent, as it was: the composer is locked while creating, but the send must not depend on it.
        let message = text
        let agent = picked
        let files = attachments.compactMap(\.ready)
        // Sent, or left out for good: one that doesn't fit stays for the next message, as in a chat.
        let submitted = Set(attachments.filter { if case .wontFit = $0.state { false } else { true } }.map(\.id))
        creating = true
        failure = nil
        defer { creating = false }
        // A create cut short when the app closed is saved: the same request again reuses its key. Until the journal
        // answers, it is unknown whether one is saved, so nothing gets a new key.
        if !restored, let journal, let owner {
            do { intent = try await journal.createIntent(owner.account, organizationID: owner.organizationID) } catch {
                failure = .notSaved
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
                failure = .notSaved
                return nil
            }
        }
        let workspace: ChatCacheKey.Workspace
        do {
            workspace = try await scope.workspaces.create(request, key: key)
        } catch let refusal as CloudRefusal {
            failure = .refused(refusal.code)
            return nil
        } catch {
            failure = .unreachable
            return nil
        }
        intent.finish()
        // Awaited, so it can't land after the next create's own save.
        if let journal, let owner { try? await journal.save(intent, account: owner.account, organizationID: owner.organizationID) }
        Task { await scope.workspaces.load() }
        guard let chat = scope.workspaces.startSession(in: workspace), let store = scope.chats.store(for: chat) else {
            failure = .noSession
            return nil
        }
        if text == message { text = "" }
        attachments.removeAll { submitted.contains($0.id) }
        refit()
        store.picked = agent
        await scope.workspaces.loadAgentOptions(workspace)
        // An unread list would send with the fallback agent, not the one picked here.
        if let read = scope.workspaces.agentOptions(workspace)?.value, let options = store.sendOptions(read),
           (try? await store.sender.send(message, attachments: files, options: options)) != nil {
            return chat
        }
        // No agent this app can send with, or the send wasn't saved: the session shows why, with the message in
        // its composer.
        store.draft = message
        store.restore(files)
        unsent = (chat, message, files)
        failure = .unsent
        return chat
    }

    /// The unsent message's session, with the message back in its composer. Nil once it is gone.
    func openUnsent(in scope: OrganizationStores) -> ChatCacheKey? {
        guard let unsent, let store = scope.chats.store(for: unsent.chat) else {
            self.unsent = nil
            if failure == .unsent { failure = nil }
            return nil
        }
        if store.draft.isEmpty && store.attachments.isEmpty {
            store.draft = unsent.message
            store.restore(unsent.attachments)
        }
        shown(unsent.chat)
        return unsent.chat
    }

    /// The account or organization changed: nothing here belongs to the next one.
    func invalidate() {
        repository = nil
        branch = nil
        text = ""
        attachments = []
        picked = nil
        failure = nil
        unsent = nil
        // What was saved went with the account's data, or stays for this organization's next visit.
        intent = CloudCreateIntent()
        restored = false
        valid = false
    }

    /// The creator screen on display, so a create finishing after you left doesn't move a later one.
    var presenting: UUID?

    /// The session opened, with the message in its composer.
    func shown(_ chat: ChatCacheKey) {
        guard unsent?.chat == chat else { return }
        unsent = nil
        if failure == .unsent { failure = nil }
    }
}

/// Home's composer for a new cloud workspace: a repository, its base branch, the agent, and the first message.
struct WorkspaceCreator: View {
    enum Presentation { case page, sheet }

    let scope: OrganizationStores
    /// A sheet over Home, as on the board; the system sheet is the glass, so the composer drops its own.
    var presentation: Presentation = .page
    /// Opened from a composer's mic: the sheet starts listening instead of raising the keyboard.
    var listening = false
    /// Opens the session in place of this screen. False when you are no longer on it.
    let opened: (ChatCacheKey) -> Bool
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

    /// What the new workspace is likely to offer, from one you made here; its own list decides once it exists.
    private var agentChoice: (options: CloudAgentOptions, choice: AgentChoice)? {
        guard let source = store.agentSource, case .options(let options) = store.agentOptions(source)?.value,
              let choice = options.choice(preferring: draft.picked) else { return nil }
        return (options, choice)
    }

    var body: some View {
        @Bindable var draft = draft
        VStack(alignment: .leading, spacing: 10) {
            if presentation == .page { Spacer(minLength: 0) }
            if let failure = draft.failure {
                Label(failure.message, systemImage: "exclamationmark.triangle")
                    .font(.footnote).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
            }
            if draft.unsent != nil {
                Button("Open session") {
                    if let chat = draft.openUnsent(in: scope) { _ = opened(chat) }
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
        .padding(.horizontal, 12).padding(.bottom, 8)
        .padding(.top, presentation == .sheet ? 20 : 0)
        .fixedSize(horizontal: false, vertical: presentation == .sheet)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
            if presentation == .sheet { fitted = height }
        }
        .frame(maxHeight: .infinity, alignment: presentation == .sheet ? .top : .bottom)
        .presentationDetents(detents)
        .navigationTitle("New Workspace")
        .onAppear {
            draft.presenting = screen
            // The board opens the sheet with the keyboard up, or listening when it came from a mic.
            if listening { Task { await voice.start() } } else if presentation == .sheet { focused = true }
        }
        .onDisappear {
            if draft.presenting == screen { draft.presenting = nil }
            keepSpoken()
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

    private var card: some View {
        @Bindable var draft = draft
        return VStack(alignment: .leading, spacing: 0) {
            chips.disabled(draft.creating).padding(.horizontal, 8).padding(.top, 4)
            if !draft.attachments.isEmpty { AttachmentStrip(store: draft).disabled(draft.creating) }
            TextField("What do you want to work on?", text: $draft.text, axis: .vertical)
                .lineLimit(1...8)
                .focused($focused)
                .disabled(draft.creating)
                .padding(.horizontal, 14).padding(.vertical, 6)
                .accessibilityIdentifier("workspace-draft")
            HStack(alignment: .center, spacing: 0) {
                AttachmentAddMenu(composer: draft).disabled(draft.creating).padding(.leading, 4)
                agentChip.disabled(draft.creating)
                Spacer(minLength: 0)
                if !draft.creating { mic }
                Group {
                    if draft.creating {
                        ProgressView().frame(width: 44, height: 44).accessibilityLabel("Creating workspace")
                    } else {
                        Button(action: create) {
                            Image(systemName: "arrow.up").font(.body.weight(.semibold)).frame(width: 32, height: 32)
                        }
                        .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
                        .frame(minWidth: 44, minHeight: 44)
                        .disabled(!draft.canCreate)
                        .accessibilityLabel("Send")
                        .accessibilityIdentifier("create-workspace")
                    }
                }
                .padding(6)
            }
        }
        .glassEffect(presentation == .page ? .regular : .identity, in: .rect(cornerRadius: 26))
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

    private var mic: some View {
        Button { focused = false; Task { await voice.start() } } label: {
            Image("lucide-mic").font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
                .accessibilityHidden(true)
                .frame(width: 32, height: 32)
        }
        .buttonStyle(.glass).buttonBorderShape(.circle)
        .disabled(draft.creating)
        .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
    }

    private var chips: some View {
        // One row, as on the board; at the accessibility sizes the chips stack so each can grow and wrap.
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 4))
        return layout { chipContent(draft.repository) }
            .buttonStyle(.plain)
    }

    /// A quiet chip, as on the board: icon, value and a small chevron in secondary text.
    private func chip<Icon: View>(_ text: String, @ViewBuilder icon: () -> Icon) -> some View {
        HStack(spacing: 5) {
            icon()
            // Wraps rather than truncates: the accessibility audit counts a truncated chip as clipped text.
            Text(verbatim: text).font(.subheadline).foregroundStyle(ZerosColor.ink)
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
        }
        .padding(.horizontal, 6).frame(minHeight: 44).contentShape(.rect)
    }

    @ViewBuilder private var agentChip: some View {
        if let agentChoice {
            let model = agentChoice.options.model(agentChoice.choice)?.label ?? agentChoice.choice.model
            Button { sheet = .agent } label: {
                chip(model) { Image("lucide-sparkle").font(.footnote).foregroundStyle(Color("orange-text")) }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Agent and model, \(model)"))
            .accessibilityIdentifier("agent-chip")
        }
    }

    @ViewBuilder private func chipContent(_ repository: RepositoryChoice?) -> some View {
        Button { sheet = .repositories } label: {
            chip(repository?.repository.repositoryName ?? String(localized: "Choose repository")) {
                if let repository { RepositoryLogo(repository: repository.repository).scaleEffect(0.8) }
                else { Image("lucide-folder").font(.footnote).foregroundStyle(ZerosColor.secondary) }
            }
        }
        .accessibilityLabel(Text("Repository, \(repository?.repository ?? String(localized: "none"))"))
        .accessibilityIdentifier("repository-chip")
        if let repository {
            let branch = draft.branch ?? repository.defaultBranch ?? String(localized: "Default branch")
            Button { sheet = .branches } label: {
                chip(branch) { Image("lucide-git-branch").font(.footnote).foregroundStyle(ZerosColor.secondary) }
            }
            .accessibilityLabel(Text("Base branch, \(branch)"))
            .accessibilityIdentifier("branch-chip")
        }
        // Where it runs: iOS starts cloud workspaces only, so the board's third chip only says so.
        HStack(spacing: 5) {
            Image("lucide-cloud").font(.footnote).foregroundStyle(ZerosColor.secondary)
            Text("Cloud").font(.subheadline).foregroundStyle(ZerosColor.secondary)
        }
        .padding(.horizontal, 6).frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Runs in the cloud")
    }

    private func create() {
        focused = false
        // Not tied to this screen: leaving it doesn't cancel a create already on its way.
        let screen = screen
        Task {
            guard let chat = await draft.create(in: scope), draft.presenting == screen, opened(chat) else { return }
            draft.shown(chat)
        }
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
                        let recent = search.isEmpty ? Self.recent(matches, used: store.repositoryGroups().map(\.repository)) : []
                        let rest = matches.filter { row in !recent.contains { $0.id == row.id } }
                        if !recent.isEmpty {
                            Section { ForEach(recent) { repositoryRow($0) } } header: { PickerHeader(title: "Recent") }
                        }
                        Section {
                            ForEach(rest) { repositoryRow($0) }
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

    /// The repository's logo, its short name and its full name, as on the board.
    private func repositoryRow(_ row: RepositoryChoice) -> some View {
        let selected = selection?.id == row.id
        return Button {
            choose(row)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                RepositoryLogo(repository: row.repository)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.repository.repositoryName).foregroundStyle(ZerosColor.ink)
                    Text(verbatim: row.repository).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                }
                Spacer()
                PickerCheck(selected: selected)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("repo-" + row.repository)
        .listRowBackground(ZerosColor.canvas)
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
                                HStack(spacing: 12) {
                                    Image("lucide-git-branch").foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
                                    Text(verbatim: branch.name).font(.body.monospaced()).foregroundStyle(ZerosColor.ink)
                                    if branch.isDefault {
                                        Text("Default").font(.caption).foregroundStyle(ZerosColor.secondary)
                                    }
                                    Spacer()
                                    PickerCheck(selected: chosen)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(chosen ? .isSelected : [])
                            .accessibilityIdentifier("branch-" + branch.name)
                            .listRowBackground(ZerosColor.canvas)
                        }
                    } footer: {
                        if !matches.isEmpty {
                            Text("The agent works on a new branch from this one.").foregroundStyle(ZerosColor.secondary)
                        }
                    }
                    if matches.isEmpty && !search.isEmpty { ContentUnavailableView.search(text: search) }
                } else if resource?.failed != true {
                    ProgressView("Loading branches")
                }
            }
            .pickerSheet("Base branch", search: $search, prompt: "Branches…") { dismiss() }
        }
        .task { await store.loadBranches(repository.repository) }
    }
}

/// A section title that passes the contrast audit, quiet like the board's.
struct PickerHeader: View {
    let title: LocalizedStringKey

    var body: some View {
        // A plain list pins its headers on a grey band that the secondary text fails contrast on; the board draws
        // them on the canvas, so the header brings its own canvas edge to edge.
        Text(title).font(.subheadline).foregroundStyle(ZerosColor.secondary).textCase(nil)
            .padding(.horizontal, 20).padding(.top, 12).padding(.bottom, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ZerosColor.canvas)
            .listRowInsets(EdgeInsets())
    }
}

/// The tick on the chosen row.
struct PickerCheck: View {
    let selected: Bool

    var body: some View {
        // Ink, not secondary: the check's thin strokes in secondary fall under the contrast audit's bar.
        if selected { Image("lucide-check").foregroundStyle(ZerosColor.ink).accessibilityHidden(true) }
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
