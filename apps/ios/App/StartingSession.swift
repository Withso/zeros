import SwiftUI
import ZerosCore

struct StartingSession: View {
    let item: WorkspaceStart
    let scope: OrganizationStores
    let replaced: (WorkspaceStart) -> Void
    @State private var editingSource: NewSessionStartRepair?
    @State private var proposedSource: NewSessionStart?
    @State private var confirmSource = false
    @State private var focused = false
    @State private var picking: NewSessionStartRepair?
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
                SessionNoticePill(notice: SessionNotice(id: "offline", words: String(localized: "Offline")))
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
                } else {
                    // Locked for the moment in which the workspace takes over. `disabled` would turn its buttons grey for that blink.
                    field.allowsHitTesting(item.editable)
                }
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
        .onAppear {
            visible = true
            item.presented = true
            if progress.firstID != nil { ComposerPasteOffer.shared.enteringWaitingSession() }
        }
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
        .sheet(item: $editingSource, onDismiss: { confirmSource = proposedSource != nil }) { repair in
            let source = repair.selection.start
            let key = source.scope
            repair.picker { pick in
                guard allowed, editingSource?.id == repair.id, repair.matches(item, in: scope), pick.scope == key,
                      let name = pick.branch ?? scope.workspaces.starts[key]?.branches.value?.reportedDefault,
                      name != source.branch, key.accepts(name) else { return }
                proposedSource = source.choosing(name)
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
        .sheet(item: $picking) { repair in
            repair.picker { pick in
                guard allowed, picking?.id == repair.id, repair.matches(item, in: scope) else { return }
                if repair.kind == .target { item.replaceTarget(pick) }
                else { item.replaceSource(pick, in: scope) }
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
            if let options = scope.shareModels {
                replacement(options) { QuietCapsuleWords(title: Text("Pick another")) }.quietCapsule()
            }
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
            QuietLine(words: notice.message)
            Button {
                guard allowed, item.startNotice == notice else { return }
                switch notice {
                case .closed:
                    if let source = item.receipt.starts?.first {
                        picking = .init(source, kind: .source, in: scope, pending: item)
                    }
                case .target:
                    if let issue = item.targetIssue {
                        picking = .init(issue, kind: .target, in: scope, pending: item)
                    }
                case .kept: item.keepAsDraft(in: scope)
                case .unchecked: item.retry(in: scope)
                }
            } label: {
                QuietCapsuleWords(title: Text(verbatim: notice.button))
            }
            .quietCapsule()
            .disabled(!allowed || item.flight != nil || item.dictating)
            .accessibilityIdentifier(notice.buttonID)
        } else if item.preview.isEmpty {
            pill
        } else {
            waiting
        }
    }

    private var branchRepair: some View {
        Menu {
            ForEach(item.receipt.starts ?? [], id: \.scope) { row in
                Button(row.scope.repository) {
                    proposedSource = nil
                    editingSource = .init(row, kind: .shared, in: scope, pending: item)
                }
            }
        } label: {
            QuietCapsuleWords(title: Text("Start from"))
        }
        .quietCapsule()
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
        if let issue = progress.accessIssue, let project = item.receipt.project {
            // Access can be denied after the server has saved the workspace.
            if progress.submitted, progress.phase == .uncertain, item.destination == nil { return progress.reason(at: date) }
            return issue.message(for: project)
        }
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
            SessionCardButton(title: Text("Wake workspace"), small: true) { item.wake(in: scope) }
                .disabled(!allowed || item.flight != nil || !scope.chats.online)
        } else if let options = correction, !options.offeredAgents.isEmpty {
            replacement(options) { SessionCardButtonLabel(title: Text("Pick another"), small: true) }.sessionCardSmallMenu()
        } else if progress.phase == .uncertain || progress.manualRetry == true || (progress.end == nil && item.receipt.correctionWorkspaceID != nil) {
            if progress.end == nil, item.receipt.workspace != nil, item.receipt.correctionWorkspaceID == nil, let name = item.receipt.agentName {
                Text(verbatim: name).font(.footnote)
            }
            SessionCardButton(title: Text("Check again"), small: true, id: "retry-create") { item.retry(in: scope) }
                .disabled(!allowed || item.flight != nil || (!scope.chats.online && progress.refusal == nil))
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

    private func replacement(_ options: CloudAgentOptions, @ViewBuilder label: () -> some View) -> some View {
        Menu {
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
        } label: {
            label()
        }
        .disabled(!allowed || item.flight != nil)
    }

    private var field: some View {
        @Bindable var item = item
        return VStack(spacing: 0) {
            if !item.attachments.isEmpty { AttachmentStrip(store: item, session: true, moving: false) }
            if open {
                NewSessionEditor(text: $item.words, selection: $item.selection, focused: $focused, expanded: false,
                                 ready: item.canQueue, send: queue, paste: item.pasteFiles, overflows: { _ in },
                                 identifier: "pending-composer", placeholder: String(localized: "Send follow up"))
                    // A letter typed then would be lost, or hold the workspace up.
                    .disabled(!item.editable)
                    .padding(.top, ComposerSize.wordsTop).layoutPriority(1)
            }
            HStack(spacing: 0) {
                AttachmentAddMenu(composer: item, plain: true)
                    .composerTouch(ComposerSize.fieldButton).padding(.trailing, ComposerSize.buttonGap)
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
        let working = item.showsStop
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
                Button(action: queue) { ComposerSendFace(isOn: item.canQueue, side: side) }
                    .disabled(!item.canQueue)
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
