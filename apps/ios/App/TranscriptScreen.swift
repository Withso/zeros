import SwiftUI
import ZerosCore

struct TranscriptScreen: View {
    let store: ChatStore
    let workspaces: WorkspaceStore
    let showStatus: () -> Void
    let select: (ChatCacheKey) -> Void
    @State private var switching = false
    @State private var position = ScrollPosition(idType: String.self)
    @State private var placedTimeline = false
    @State private var atBottom = true
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.verticalSizeClass) private var verticalSize
    @State private var expanded: Set<String> = []
    @State private var expandedRuns: Set<String> = []

    private var key: ChatCacheKey.Workspace { store.key.workspace }
    /// Only a session started here has no summary: chat routes are otherwise opened from a listed one.
    private var isNew: Bool { store.metadata == nil }
    private var title: String { store.metadata.map(sessionTitle) ?? String(localized: "New session") }

    /// Messages on their way, or sent and not yet read back, drawn as bubbles until the transcript has them.
    private var outgoing: [OutgoingMessage] {
        let rows = store.transcript.value?.read.snapshot?.rows.values
        let sender = store.sender
        return SendCardStatus.outgoing(sender.queue, held: sender.held, confirming: sender.confirming)
            .filter { item in !(rows?.contains { $0.msgId == item.id } ?? false) && !item.text.isEmpty }
    }

    private func bubble(_ message: OutgoingMessage) -> some View {
        VStack(alignment: .trailing, spacing: 6) {
            Text(verbatim: message.text).font(.body).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(ZerosColor.surface, in: .rect(cornerRadius: 18))
                .accessibilityIdentifier("outgoing-message")
            if message.sending {
                HStack(spacing: 5) {
                    ProgressView().controlSize(.mini)
                    Text("Sending…").font(.caption).foregroundStyle(ZerosColor.secondary)
                }
                .transition(.opacity)
            }
        }
        .padding(.leading, 48).frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.vertical, 6)
        .animation(.snappy, value: message.sending)
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if case .unavailableInThisVersion = workspaces.detail(key)?.value {
                Label("Not available in this version", systemImage: "lock")
            }
            if store.transcript.failed {
                Button("Couldn’t load chat. Try again") { Task { await store.open(older: store.requestedOlder) } }
            }
            if isNew && store.created {
                // On the server already: its summary is unknown, not missing.
                if !outgoing.isEmpty {
                    VStack(spacing: 0) { ForEach(outgoing) { bubble($0) } }
                        .padding(.horizontal, 20).padding(.top, 12)
                        .frame(maxHeight: .infinity, alignment: .top)
                } else if workspaces.sessions(in: key)?.loading == true {
                    ProgressView("Loading chat").frame(maxHeight: .infinity)
                } else {
                    Button("Couldn’t load this session. Try again") { Task { await store.lookUpSummary() } }
                        .frame(minHeight: 44).frame(maxHeight: .infinity)
                }
            } else if isNew && store.transcript.value == nil {
                ContentUnavailableView("New session", systemImage: "square.and.pencil")
                    .frame(maxHeight: .infinity)
            } else if let page = store.transcript.value {
                if page.groups.isEmpty && page.read.nextRangeRequest == nil && outgoing.isEmpty {
                    ContentUnavailableView("No messages yet", systemImage: "text.bubble")
                } else {
                    timeline(page)
                }
            } else if !store.transcript.failed {
                ProgressView("Loading chat").frame(maxHeight: .infinity)
            }
            Spacer(minLength: 0)
            // In the stack, not a safe-area inset over the timeline, so the timeline ends where the composer starts.
            ChatComposerArea(store: store, workspaces: workspaces)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .toolbarVisibility(.hidden, for: .navigationBar)
        .sheet(isPresented: $switching) {
            NavigationStack {
                List {
                    ForEach(workspaces.sessions(in: key)?.value?.chats ?? [], id: \.id) { chat in
                        Button {
                            switching = false
                            if chat.id != store.key.chatID { select(.init(workspace: key, chatID: chat.id)) }
                        } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(sessionTitle(chat)).font(.body).foregroundStyle(ZerosColor.ink)
                                    if case .string(let model) = chat.fields["model"] {
                                        Text(model).font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary)
                                    }
                                }
                                Spacer(minLength: 0)
                                if chat.id == store.key.chatID {
                                    Image("lucide-check").font(.body).foregroundStyle(ZerosColor.ink)
                                }
                            }
                            .frame(minHeight: 44).contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(chat.id == store.key.chatID ? .isSelected : [])
                        .accessibilityIdentifier("session-choice-" + chat.id)
                    }
                }
                .tint(ZerosColor.ink)
                .navigationTitle("Sessions")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if let page = store.transcript.value, !page.groups.isEmpty {
                        ToolbarItem(placement: .topBarLeading) {
                            Button {
                                guard store.metadata != nil, let current = store.transcript.value else { return }
                                copy(current.copyText)
                                switching = false
                            } label: {
                                Label {
                                    Text(page.read.nextRangeRequest == nil ? "Copy transcript" : "Copy loaded transcript")
                                } icon: { Image("lucide-copy") }
                            }
                        }
                    }
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { switching = false } }
                }
            }
            .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        }
    }

    private var header: some View {
        Group {
            if typeSize.isAccessibilitySize && verticalSize != .compact {
                VStack(spacing: 4) {
                    HStack { back; Spacer(); workspaceMenu }
                    switcher
                }
            } else {
                HStack(spacing: 8) { back; switcher.frame(maxWidth: .infinity); workspaceMenu }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 4)
        .frame(maxWidth: .infinity).background(ZerosColor.canvas)
    }

    /// A 44 pt glass circle, as iOS 26 draws a navigation bar's buttons.
    private func circle(_ systemName: String) -> some View {
        Image(systemName: systemName).font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
            .accessibilityHidden(true)
            .frame(width: 44, height: 44)
            .glassEffect(.regular, in: .circle)
            .contentShape(.circle)
    }

    private var back: some View {
        Button { dismiss() } label: {
            circle("chevron.backward")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back")
    }

    private var switcher: some View {
        Button { switching = true } label: {
            HStack(spacing: 6) {
                if store.sender.busy || !outgoing.isEmpty {
                    ActivityLead(subject: .session(id: store.key.chatID), working: true)
                }
                Text(title).font(.headline).foregroundStyle(ZerosColor.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    .fixedSize(horizontal: false, vertical: true)
                Image("lucide-chevron-down").font(.caption).foregroundStyle(ZerosColor.secondary)
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityHint("Switch sessions")
        .accessibilityIdentifier("session-switcher")
    }

    private var workspaceMenu: some View {
        Menu {
            Section("Sessions") {
                ForEach(workspaces.sessions(in: key)?.value?.chats ?? [], id: \.id) { chat in
                    Button {
                        if chat.id != store.key.chatID { select(.init(workspace: key, chatID: chat.id)) }
                    } label: {
                        if chat.id == store.key.chatID { Label(sessionTitle(chat), systemImage: "checkmark") }
                        else { Text(sessionTitle(chat)) }
                    }
                }
            }
            if workspaces.canStartSession(in: key) {
                Button("New session", systemImage: "square.and.pencil") {
                    if let next = workspaces.startSession(in: key) { select(next) }
                }
            }
            if case .available = workspaces.detail(key)?.value {
                Button("Workspace status", systemImage: "info.circle", action: showStatus)
            }
        } label: {
            circle("ellipsis")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Workspace menu")
    }

    private func timeline(_ page: TranscriptPage) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if page.read.nextRangeRequest != nil {
                    Button("Load earlier messages") {
                        Task { await store.open(older: true) }
                    }.frame(minHeight: 44).disabled(store.transcript.loading)
                }
                ForEach(page.groups) { group in
                    if group.entries.count >= 3 {
                        VStack(alignment: .leading, spacing: 0) {
                            RunHeader(group: group, open: expandedRuns.contains(group.id)) {
                                if !expandedRuns.insert(group.id).inserted { expandedRuns.remove(group.id) }
                            }
                            if expandedRuns.contains(group.id) {
                                ForEach(group.entries) { entry in row(entry, page: page) }.padding(.leading, 12)
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(group.entries) { entry in row(entry, page: page) }
                        }
                    }
                }
                ForEach(outgoing) { bubble($0).id("outgoing-" + $0.id) }
            }
            .scrollTargetLayout()
        }
        .contentMargins(.horizontal, 20, for: .scrollContent)
        .contentMargins(.vertical, 12, for: .scrollContent)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.topLeading, for: .alignment)
        .scrollPosition($position, anchor: .top)
        .onScrollGeometryChange(for: Bool?.self) { geometry in
            guard geometry.contentSize.height > 0, geometry.containerSize.height > 0 else { return nil }
            return geometry.contentSize.height + geometry.contentInsets.top + geometry.contentInsets.bottom > geometry.containerSize.height
        } action: { _, needsScroll in
            guard !placedTimeline, let needsScroll, let last = page.groups.last?.id else { return }
            placedTimeline = true
            if needsScroll { position.scrollTo(id: last, anchor: .bottom) }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.visibleRect.maxY >= geometry.contentSize.height - 16
        } action: { _, nearEnd in atBottom = nearEnd }
        .onChange(of: page.groups.last?.entries.last?.id) { _, _ in
            if atBottom { position.scrollTo(edge: .bottom) }
        }
        // Your own message always brings the chat to its end.
        .onChange(of: outgoing.last?.id) { _, id in
            if id != nil { withAnimation(.snappy) { position.scrollTo(edge: .bottom) } }
        }
        .overlay(alignment: .bottom) {
            if !atBottom {
                Button { position.scrollTo(edge: .bottom) } label: {
                    Image("lucide-arrow-down").font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.ink)
                        .accessibilityHidden(true)
                        .frame(width: 44, height: 44)
                        .glassEffect(.regular, in: .circle)
                        .contentShape(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Latest messages")
                .padding(.bottom, 8)
                .transition(.opacity)
            }
        }
        .scrollDismissesKeyboard(.immediately)
        .refreshable {
            await store.open()
            await store.sender.refreshDelivered()
        }
        .accessibilityIdentifier("transcript-timeline")
    }

    private func row(_ entry: TranscriptEntry, page: TranscriptPage) -> some View {
        TranscriptRow(entry: entry, page: page, expanded: $expanded, copy: copy).padding(.vertical, entry.tool == nil ? 6 : 0)
    }

    private func copy(_ text: String) {
        guard store.metadata != nil else { return }
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true])
    }
}

private struct TranscriptRow: View {
    let entry: TranscriptEntry
    let page: TranscriptPage
    @Binding var expanded: Set<String>
    let copy: (String) -> Void
    var ancestors: Set<String> = []
    @State private var showingPrevious = false

    @ViewBuilder var body: some View {
        switch entry.content {
        case let .user(text, attachments):
            VStack(alignment: .trailing, spacing: 6) {
                if !attachments.isEmpty { attachmentChips(attachments) }
                if !text.full.isEmpty {
                    VStack(alignment: .leading) { literal(text) }.font(.body).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(ZerosColor.surface, in: .rect(cornerRadius: 18))
                }
            }
            .padding(.leading, 48).frame(maxWidth: .infinity, alignment: .trailing)
        case let .assistant(text, blocks):
            TranscriptMarkdown(blocks: blocks, copy: copy).frame(maxWidth: .infinity, alignment: .leading)
            if text.truncated { truncation(text.full) }
        case .tool(let tool):
            disclosure(entry.id, expanded: $expanded) { ToolRow(face: tool.face) }
                .accessibilityIdentifier("tool-" + entry.id)
            if expanded.contains(entry.id) {
                VStack(alignment: .leading, spacing: 8) {
                    if tool.detail.truncated { truncation(tool.fullOutput, output: true) }
                    if !tool.detail.visible.isEmpty {
                        Text(verbatim: tool.detail.visible).font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary)
                            .textSelection(.enabled).lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(ZerosColor.surface, in: .rect(cornerRadius: 10))
                            .overlay {
                                RoundedRectangle(cornerRadius: 10)
                                    .strokeBorder(tool.face.failed ? Color("red-text").opacity(0.5) : Color("border2"))
                            }
                    }
                    if let children = page.children[tool.callID] { nested(children) }
                }
                .padding(.bottom, 6)
            }
            if let older = page.predecessors[entry.id] {
                Button("+\(older.count) more") { showingPrevious.toggle() }
                    .font(.subheadline).foregroundStyle(ZerosColor.secondary).frame(minHeight: 44)
                if showingPrevious { nested(older) }
            }
        case .thinking(let text):
            if let text {
                disclosure(entry.id, expanded: $expanded) {
                    ToolRow(face: ToolFace(icon: .thinking, label: String(localized: "Thinking"),
                                           target: ToolFace.oneLine(text.visible, limit: 80)))
                }
                if expanded.contains(entry.id) {
                    literal(text).font(.subheadline).foregroundStyle(ZerosColor.secondary).padding(.bottom, 6)
                }
            } else {
                ToolRow(face: ToolFace(icon: .thinking, label: String(localized: "Thinking (redacted)"))).frame(minHeight: 44)
            }
        case .system(let text): literal(text).font(.subheadline).foregroundStyle(ZerosColor.secondary)
        case .question(let text):
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image("lucide-circle-question-mark").foregroundStyle(Color("orange-text"))
                    Text("Question").font(.subheadline.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                }
                literal(text).foregroundStyle(ZerosColor.ink)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ZerosColor.surface, in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color("orange-text").opacity(0.5)) }
        case let .notice(text, error):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(error ? "lucide-circle-alert" : "lucide-triangle-alert")
                    .foregroundStyle(error ? Color("red-text") : ZerosColor.secondary)
                    .accessibilityLabel(error ? "Error" : "Warning")
                VStack(alignment: .leading, spacing: 2) { literal(text) }
                    .font(.subheadline).foregroundStyle(error ? Color("red-text") : ZerosColor.secondary)
            }
        case let .mode(label, reason):
            if let reason {
                disclosure(entry.id, expanded: $expanded) {
                    ToolRow(face: ToolFace(icon: .mode, label: label))
                }
                if expanded.contains(entry.id) { literal(reason).font(.subheadline).foregroundStyle(ZerosColor.secondary) }
            } else {
                ToolRow(face: ToolFace(icon: .mode, label: label)).frame(minHeight: 44)
            }
        case .unsupported:
            Text("This message isn’t supported in this version").font(.subheadline).foregroundStyle(ZerosColor.secondary)
        case .hidden: EmptyView()
        }
    }

    /// Sent photos and files by name. History holds no bytes, so there is nothing to preview.
    private func attachmentChips(_ attachments: [TranscriptAttachment]) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
                Label(attachment.label, systemImage: attachment.isImage ? "photo" : "doc.text")
                    .font(.footnote).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.quaternary, in: .capsule)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("sent-attachments")
    }

    @ViewBuilder private func literal(_ text: TranscriptText) -> some View {
        Text(verbatim: text.visible).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        if text.truncated { truncation(text.full) }
    }

    private func truncation(_ full: String, output: Bool = false) -> some View {
        HStack {
            Text(output ? "Output truncated" : "Text truncated").font(.footnote).foregroundStyle(ZerosColor.secondary)
            Spacer()
            Button(output ? "Copy full output" : "Copy full text") { copy(full) }
                .font(.footnote.weight(.medium)).foregroundStyle(ZerosColor.ink).frame(minHeight: 44)
        }
    }

    private func nested(_ entries: [TranscriptEntry]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(entries) { child in
                if child.id != entry.id && !ancestors.contains(child.id) {
                    TranscriptRow(entry: child, page: page, expanded: $expanded, copy: copy,
                                  ancestors: ancestors.union([entry.id]))
                }
            }
        }
        .padding(.leading, 12)
    }
}

/// One tool row: icon, what it did, the target, then its result, on one line, as the Mac draws it.
private struct ToolRow: View {
    let face: ToolFace

    var body: some View {
        HStack(spacing: 8) {
            Image(face.icon.rawValue).font(.subheadline)
                .foregroundStyle(face.failed ? Color("red-text") : ZerosColor.secondary)
                .frame(width: 20)
                .accessibilityHidden(true)
            Text(face.label).font(.subheadline).foregroundStyle(face.failed ? Color("red-text") : ZerosColor.ink)
                .lineLimit(1).layoutPriority(1)
            if let target = face.target {
                if face.targetIsFile {
                    FileTag(name: target)
                } else {
                    Text(verbatim: target)
                        .font(face.targetIsCode ? ZerosType.toolTarget : .subheadline)
                        .foregroundStyle(ZerosColor.secondary).lineLimit(1).truncationMode(.tail)
                }
            }
            Spacer(minLength: 4)
            if let added = face.added, let removed = face.removed {
                HStack(spacing: 4) {
                    Text(verbatim: "+\(added)").foregroundStyle(ZerosColor.additionText)
                    Text(verbatim: "−\(removed)").foregroundStyle(ZerosColor.deletionText)
                }
                .font(ZerosType.toolTarget).fixedSize()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text("\(added) lines added, \(removed) removed"))
            } else if let trailing = face.trailing {
                Text(verbatim: trailing).font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary).fixedSize()
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// A file name as a tag: a small typed letter, then the name, on a quiet chip.
struct FileTag: View {
    let name: String

    var body: some View {
        HStack(spacing: 5) {
            Text(verbatim: Self.letter(name)).font(.system(size: 9, weight: .bold)).foregroundStyle(ZerosColor.secondary)
                .frame(width: 14, height: 14)
                .background(Color("bg4"), in: .rect(cornerRadius: 3))
                .accessibilityHidden(true)
            Text(verbatim: name).font(.subheadline).foregroundStyle(ZerosColor.ink).lineLimit(1).truncationMode(.middle)
        }
        .padding(.horizontal, 6).padding(.vertical, 3)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 6))
        .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(Color("border2")) }
    }

    /// The extension's first letter, as the Mac's file tags show it: S for Swift, T for TypeScript.
    static func letter(_ name: String) -> String {
        guard let ext = name.split(separator: ".").last, ext.count < name.count else { return "F" }
        return String(ext.prefix(1)).uppercased()
    }
}

/// A finished run folded into one sentence: "Explored 4 files, ran 2 commands · 1m 40s". Open to see each step.
private struct RunHeader: View {
    let group: TranscriptGroup
    let open: Bool
    let toggle: () -> Void

    private var summary: String {
        let sentence = runSummary(group.entries.compactMap { $0.tool?.face })
        let times = group.entries.compactMap(\.createdAt)
        guard let first = times.min(), let last = times.max(), let duration = runDuration(milliseconds: last - first) else {
            return sentence
        }
        return sentence + " · " + duration
    }

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 6) {
                Image("lucide-chevron-right").font(.caption).foregroundStyle(ZerosColor.secondary)
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .accessibilityHidden(true)
                Text(summary).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }
}

private func disclosure<Label: View>(_ id: String, expanded: Binding<Set<String>>,
                                     @ViewBuilder label: () -> Label) -> some View {
    Button {
        if !expanded.wrappedValue.insert(id).inserted { expanded.wrappedValue.remove(id) }
    } label: {
        HStack(spacing: 6) {
            label()
            Image(expanded.wrappedValue.contains(id) ? "lucide-chevron-up" : "lucide-chevron-down")
                .font(.caption).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
        }
        .frame(minHeight: 44).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityValue(expanded.wrappedValue.contains(id) ? "Expanded" : "Collapsed")
}
