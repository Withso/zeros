import SwiftUI
import ZerosCore

struct StartingSession: View {
    let item: WorkspaceStart
    let scope: OrganizationStores
    let replaced: (WorkspaceStart) -> Void
    @State private var editingSource: NewSessionStart?
    @State private var proposedSource: NewSessionStart?
    @State private var confirmSource = false
    @State private var focused = false
    @State private var picking = false
    @State private var safeBottom: CGFloat = 0
    @State private var voice = VoiceInput()
    @State private var visible = false
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var phase

    private var allowed: Bool {
        guard scope.canStartWorkspace else { return false }
        guard let workspace = item.receipt.workspace else { return true }
        return !scope.workspaces.isRevoked(workspace.workspaceID)
            && (scope.workspaces.document(workspace) == nil || scope.mayWrite(in: workspace))
    }
    private var project: String { item.receipt.project?.name ?? item.repository.repositoryName }
    private var progress: WorkspaceProgress { item.progress }
    private var hasDraft: Bool { !item.words.isBlank || !item.attachments.isEmpty }
    private var open: Bool { focused || hasDraft }

    var body: some View {
        VStack(spacing: ComposerSize.cardGap) {
            if progress.phase == .offline {
                Text("Offline").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .padding(.horizontal, 14).padding(.vertical, 8).composerCard()
            }
            if typeSize.isAccessibilitySize {
                ScrollView { status }
                    .defaultScrollAnchor(.bottom)
                    .scrollBounceBehavior(.basedOnSize)
                    .onTapGesture { focused = false }
            } else {
                Color.clear.contentShape(.rect).onTapGesture { focused = false }
                status
            }
            if allowed {
                if voice.active {
                    ComposerInlineDictation(voice: voice, text: item.words, selection: item.selection,
                                             tiles: item.attachments.isEmpty ? nil : AttachmentStrip(store: item, session: true, moving: false),
                                             cancel: { item.cancelDictation(voice, in: scope) }, finish: finishVoice)
                } else { field.disabled(!item.editable) }
                if let problem = voice.problem { VoiceProblemNotice(problem: problem) { voice.dismissProblem() } }
            }
        }
        .padding(.horizontal, open ? ComposerSize.openMargin : ComposerSize.fieldMargin)
        .padding(.bottom, ComposerSize.bottomGap(safeBottom))
        .readsBottomInset(into: $safeBottom)
        .background(ZerosColor.canvas)
        .id(item.id)
        .navigationTitle("New workspace").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                WorkspaceWaitingMenu(stop: allowed && item.canStop ? { item.stop(in: scope) } : nil)
            }
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text("New workspace").font(.headline)
                    if !typeSize.isAccessibilitySize, item.startNotice == nil {
                        Text(verbatim: project).font(.footnote).foregroundStyle(ZerosColor.secondary)
                    }
                }
                .lineLimit(1).accessibilityElement(children: .combine).accessibilityIdentifier("pending-title")
            }
        }
        .onChange(of: item.composedText) { if !item.attachments.isEmpty { item.refit() } }
        .onChange(of: focused) { item.focused = focused }
        .onAppear { visible = true; item.presented = true }
        .onChange(of: voice.active) {
            if !voice.active, visible, allowed { focused = true }
        }
        .onChange(of: voice.problem) {
            if voice.problem != nil, !voice.active { item.cancelDictation(voice, in: scope) }
        }
        .onChange(of: allowed) { if !allowed { item.cancelDictation(voice, in: scope); focused = false } }
        .onChange(of: phase) { if phase != .active { finishVoice() } }
        .onDisappear {
            visible = false
            item.presented = false
            finishVoice()
            item.focused = false
        }
        .sheet(isPresented: Binding(get: { editingSource != nil }, set: { if !$0 { editingSource = nil } }),
               onDismiss: { confirmSource = proposedSource != nil }) {
            if let source = editingSource {
                let key = source.scope
                NewSessionStartPicker(store: scope.workspaces, repository: key.repository, projectID: key.projectID,
                                      defaultBranch: nil, selected: source.branch, repositoryID: key.repositoryID,
                                      current: source, allowPullRequests: false, allowTarget: false) { pick in
                    guard allowed, let name = pick.branch ?? scope.workspaces.starts[key]?.branches.value?.reportedDefault,
                          name != source.branch, key.accepts(name) else { return }
                    proposedSource = source.choosing(name)
                }
            }
        }
        .confirmationDialog("Send with this branch?", isPresented: $confirmSource, titleVisibility: .visible) {
            Button("Send") {
                if allowed, let pick = proposedSource, let next = scope.newWorkspace.resendShared(item, from: pick, in: scope) {
                    replaced(next)
                }
            }
        } message: {
            if let pick = proposedSource { Text(verbatim: pick.scope.repository + " · " + (pick.branch ?? "")) }
        }
        .sheet(isPresented: $picking) {
            if case .closed = item.startNotice, let source = item.receipt.starts?.first {
                NewSessionStartPicker(store: scope.workspaces, repository: source.scope.repository, projectID: source.scope.projectID,
                                      defaultBranch: source.defaultBranch, selected: nil, repositoryID: source.scope.repositoryID,
                                      current: source.start, allowPullRequests: true) { pick in
                    if allowed { item.replaceSource(pick, in: scope) }
                }
            } else if let issue = item.targetIssue {
                NewSessionStartPicker(store: scope.workspaces, repository: issue.scope.repository, projectID: issue.scope.projectID,
                                      defaultBranch: issue.defaultBranch, selected: nil, repositoryID: issue.scope.repositoryID,
                                      current: issue.start, allowPullRequests: false, targetOnly: true) { pick in
                    if allowed { item.replaceTarget(pick) }
                }
            }
        }
    }

    @ViewBuilder private var status: some View {
        if scope.newWorkspace.storageProblem {
            Button("Couldn’t save draft. Try again") {
                scope.newWorkspace.retrySaving()
                Task {
                    await scope.newWorkspace.settled()
                    item.check(in: scope, automatic: true)
                }
            }.frame(minHeight: 44)
        } else if progress.end != nil {
            waiting
        } else if let refusal = progress.refusal {
            Text(CreateFailure.refused(refusal.code).message).font(.subheadline)
            if item.preview.isEmpty { check } else { waiting }
            if progress.shared == true, item.destination == nil { branchRepair }
        } else if progress.sharedIssue == .source {
            Text("Check the starting branch.").font(.subheadline)
            if item.preview.isEmpty { check } else { waiting }
            branchRepair
        } else if progress.sharedIssue == .model {
            if item.preview.isEmpty { check } else { waiting }
            if let options = scope.shareModels { replacement(options) }
            else { Text("Waiting for a model").font(.subheadline) }
        } else if progress.phase == .stopped {
            if item.preview.isEmpty { pill } else { waiting }
        } else if let notice = item.startNotice {
            let files = item.messages.flatMap(\.attachments)
            if !files.isEmpty { AttachmentStrip(store: item, session: true, held: files) }
            if !item.preview.isEmpty {
                Text(verbatim: item.preview.joined(separator: "\n")).lineLimit(3).frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14).composerCard()
                    .contextMenu {
                        if allowed && item.canStop { Button("Stop") { item.stop(in: scope) } }
                    }
            }
            Text(verbatim: notice.message)
                .font(.subheadline).foregroundStyle(ZerosColor.secondary)
                .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            Button(notice.button) {
                guard allowed, item.startNotice == notice else { return }
                switch notice {
                case .closed, .target: picking = true
                case .kept: item.keepAsDraft(in: scope)
                case .unchecked: item.retry(in: scope)
                }
            }
            .buttonStyle(.glass).controlSize(.large)
            .disabled(!allowed || item.flight != nil || item.dictating)
            .accessibilityIdentifier(notice.buttonID)
        } else if item.preview.isEmpty {
            pill
        } else {
            waiting
        }
    }

    private var branchRepair: some View {
        Menu("Start from") {
            ForEach(item.receipt.starts ?? [], id: \.scope) { row in
                Button(row.scope.repository) {
                    proposedSource = nil
                    editingSource = row.start
                }
            }
        }
        .buttonStyle(.glass).frame(minHeight: 44)
        .disabled(!allowed || item.flight != nil || !scope.chats.online)
    }

    private var correction: CloudAgentOptions? {
        guard progress.end == nil, progress.accessIssue == nil,
              let key = item.receipt.workspace, item.receipt.correctionWorkspaceID == key.workspaceID,
              case .options(let options) = scope.workspaces.agentOptions(key)?.value,
              options.workspaceId == key.workspaceID else { return nil }
        return scope.newWorkspace.projects.agents.value?.options(using: options) ?? options
    }

    private var waiting: some View {
        WorkspaceWaitClock(since: timed ? progress.since : nil) { date in
            let rows = item.messages.map {
                SessionQueuedMessage(pending: $0, editable: allowed && item.editable && item.handing != $0.id)
            }
            let preview = item.awaitingDecision && item.preview.isEmpty ? [item.composedText] : item.preview
            WorkspaceWaitingCard(preview: preview, rows: rows, reason: reason(at: date), moving: moving,
                                 since: timed ? progress.since : nil, error: progress.end == .failed || progress.end == .recoverable,
                                 previewLineLimit: typeSize.sessionLines(1), act: handle) {
                check
            }
        }
    }

    private func handle(_ action: SessionQueueRowAction) {
        switch action {
        case .copy(let id):
            if let message = item.messages.first(where: { $0.id == id }) { SessionClipboard.copy(message.text) }
        case .edit(let id), .delete(let id):
            guard allowed, let message = item.messages.first(where: { $0.id == id }) else { return }
            item.remove(message, edit: action == .edit(id))
        default: break
        }
    }

    private func reason(at date: Date) -> String {
        if item.awaitingDecision { return item.recoveryReason }
        if progress.end == .stopping {
            if progress.phase == .offline || (progress.phase == .uncertain && item.destination == nil) {
                return progress.reason(at: date)
            }
            return String(localized: "Stopping")
        }
        if let issue = progress.accessIssue, let project = item.receipt.project { return issue.message(for: project) }
        if progress.refusal != nil || progress.confirmingAgent == true { return String(localized: "Not sent") }
        if progress.phase == .uncertain {
            if progress.sharedIssue == .source { return String(localized: "Check the starting branch.") }
            if progress.sharedIssue == .model || (progress.shared == true && item.receipt.correctionWorkspaceID != nil) {
                return String(localized: "Choose an available model or setting.")
            }
            if item.receipt.correctionWorkspaceID != nil {
                if correction?.offeredAgents.isEmpty == true {
                    return String(localized: "No agent is set up. Add one in Zeros on your Mac.")
                }
                if let options = correction, let choice = item.receipt.choice, let organization = scope.organization() {
                    let name = item.receipt.agentName ?? AgentNames.product(agentID: choice.agent,
                                                                           name: options.agent(choice.agent)?.name ?? choice.agent)
                    return String(localized: "\(name) isn’t set up for \(organization.name).")
                }
                return String(localized: "Waiting for a model")
            }
            if item.destination != nil { return String(localized: "Couldn’t confirm the workspace branch.") }
        }
        return progress.reason(at: date)
    }

    private var moving: Bool { !item.awaitingDecision && progress.manualRetry != true && progress.phase != .uncertain && progress.phase != .stopped }
    private var timed: Bool { moving && progress.end == nil && progress.phase != .offline }

    @ViewBuilder private var check: some View {
        if item.awaitingDecision {
            StartRecoveryAction(item: item, scope: scope)
        } else if progress.phase == .stopped && progress.end == nil {
            Button("Wake workspace") { item.wake(in: scope) }
                .buttonStyle(.glass).frame(minHeight: 44).disabled(!allowed || item.flight != nil || !scope.chats.online)
        } else if let options = correction, !options.offeredAgents.isEmpty {
            replacement(options)
        } else if progress.phase == .uncertain || progress.manualRetry == true || (progress.end == nil && item.receipt.correctionWorkspaceID != nil) {
            if progress.end == nil, item.receipt.workspace != nil, item.receipt.correctionWorkspaceID == nil, let name = item.receipt.agentName {
                Text(verbatim: name).font(.footnote)
            }
            Button("Check again") { item.retry(in: scope) }
                .buttonStyle(.glass).frame(minHeight: 44)
                .disabled(!allowed || item.flight != nil || (!scope.chats.online && progress.refusal == nil))
                .accessibilityIdentifier("retry-create")
        }
    }

    private var pill: some View {
        WorkspaceWaitClock(since: timed ? progress.since : nil) { date in
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(spacing: 6))
            layout {
                if moving { RunStream(phase: 0, since: progress.since, side: 12) }
                if timed {
                    let initial = progress.phase == .creating && date < progress.since.addingTimeInterval(90)
                    Text(verbatim: initial ? String(localized: "Creating the workspace") : reason(at: date))
                        .accessibilityIdentifier("creating-pill")
                    Text(progress.since, style: .timer).monospacedDigit().fixedSize().foregroundStyle(ZerosColor.secondary)
                } else {
                    Text(verbatim: reason(at: date)).accessibilityIdentifier("creating-pill")
                    check
                }
            }
            .boardFont(14).padding(.horizontal, 14).padding(.vertical, 9)
            .background(opaque ? ZerosColor.surface : Color.clear, in: Capsule())
            .composerCard()
        }
    }

    private func replacement(_ options: CloudAgentOptions) -> some View {
        Menu("Pick another") {
            ForEach(options.offeredAgents, id: \.id) { agent in
                if item.receipt.choice?.agent == agent.id {
                    ForEach(agent.models, id: \.id) { model in
                        Button(AgentNames.model(id: model.id)) {
                            item.replaceAgent(AgentChoice(agent: agent.id, model: model.id, permissionMode: ""), in: scope)
                        }
                    }
                } else {
                    Button(AgentNames.product(agentID: agent.id, name: agent.name)) {
                        item.replaceAgent(AgentChoice(agent: agent.id, model: "", permissionMode: ""), in: scope)
                    }
                }
            }
        }
        .buttonStyle(.glass).frame(minHeight: 44).disabled(!allowed || item.flight != nil)
    }

    private var showsStop: Bool {
        item.canStop && progress.phase != .offline && progress.phase != .uncertain
    }

    private var field: some View {
        @Bindable var item = item
        return VStack(spacing: 0) {
            if !item.attachments.isEmpty { AttachmentStrip(store: item, session: true, moving: false) }
            if open {
                NewSessionEditor(text: $item.words, selection: $item.selection, focused: $focused, expanded: false,
                                 ready: item.canQueue, send: queue, paste: item.pasteFiles, overflows: { _ in },
                                 identifier: "pending-composer", placeholder: String(localized: "Send follow up"))
                    .padding(.top, ComposerSize.wordsTop).layoutPriority(1)
            }
            HStack(spacing: 0) {
                AttachmentAddMenu(composer: item, plain: true)
                if open {
                    if let choice = item.receipt.choice {
                        Text(verbatim: AgentNames.model(id: choice.model)).font(.subheadline).lineLimit(1)
                            .foregroundStyle(ZerosColor.secondary)
                    }
                    Spacer(minLength: 0)
                } else {
                    Button { focused = true } label: {
                        Text("Send follow up").foregroundStyle(ZerosColor.secondary)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                    }.accessibilityIdentifier("pending-composer")
                }
                actions
            }
            .buttonStyle(.plain).composerClosedRow()
            .padding(.top, open ? ComposerSize.barGap : 0).padding(.bottom, open ? 4 : 0)
        }
        .modifier(ComposerGlass(open: open))
    }

    private var actions: some View {
        let working = showsStop
        let side = working && hasDraft ? ComposerSize.workingButton : ComposerSize.fieldButton
        return HStack(spacing: 0) {
            if !(working && hasDraft) {
                Button {
                    focused = false
                    Task { if visible && allowed { await item.dictate(voice, in: scope) } }
                } label: {
                    ComposerDisc(image: "lucide-mic", side: ComposerSize.fieldButton)
                }
                .disabled(item.dictating).accessibilityLabel("Dictate").accessibilityIdentifier("voice")
            }
            if working {
                SessionStopDisc(state: .idle, side: side) { item.stop(in: scope) }
            }
            if hasDraft || (open && !working) {
                Button(action: queue) { ComposerAction(kind: .send, side: side) }
                    .disabled(!item.canQueue).opacity(item.canQueue ? 1 : 0.4)
                    .accessibilityLabel("Add to queue").accessibilityIdentifier("send")
            }
        }
        .padding(.horizontal, (side - ComposerSize.touch) / 2)
    }

    private func queue() {
        guard allowed, item.canQueue else { return }
        item.enqueue()
        ComposerPasteOffer.shared.sentFromWorkspace()
        focused = false
        item.check(in: scope, automatic: true)
    }

    private func finishVoice() {
        item.finishDictation(voice, in: scope)
    }
}
