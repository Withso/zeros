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
                if workspaces.sessions(in: key)?.loading == true {
                    ProgressView("Loading chat").frame(maxHeight: .infinity)
                } else {
                    Button("Couldn’t load this session. Try again") { Task { await store.lookUpSummary() } }
                        .frame(minHeight: 44).frame(maxHeight: .infinity)
                }
            } else if isNew && store.transcript.value == nil {
                ContentUnavailableView("New session", systemImage: "square.and.pencil")
                    .frame(maxHeight: .infinity)
            } else if let page = store.transcript.value {
                if page.groups.isEmpty && page.read.nextRangeRequest == nil {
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
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(sessionTitle(chat))
                                    if case .string(let model) = chat.fields["model"] {
                                        Text(model).font(.subheadline).foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if chat.id == store.key.chatID { Image(systemName: "checkmark") }
                            }
                        }
                        .accessibilityAddTraits(chat.id == store.key.chatID ? .isSelected : [])
                        .accessibilityIdentifier("session-choice-" + chat.id)
                    }
                    if let page = store.transcript.value, !page.groups.isEmpty {
                        Button(page.read.nextRangeRequest == nil ? "Copy transcript" : "Copy loaded transcript",
                               systemImage: "doc.on.doc") {
                            guard store.metadata != nil, let current = store.transcript.value else { return }
                            copy(current.copyText)
                            switching = false
                        }
                    }
                }
                .navigationTitle("Sessions")
                .toolbar { Button("Done") { switching = false } }
            }
            .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        }
    }

    private var header: some View {
        Group {
            if verticalSize == .compact {
                HStack(spacing: 8) { back; switcher; workspaceMenu }
            } else if typeSize.isAccessibilitySize {
                stackedHeader
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { back; switcher.fixedSize(); workspaceMenu }
                    stackedHeader
                }
            }
        }
        .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(.primary)
        .padding(.horizontal).padding(.vertical, 4)
        .frame(maxWidth: .infinity).background(.background)
    }

    private var stackedHeader: some View {
        VStack(spacing: 4) {
            HStack { back; Spacer(); workspaceMenu }
            switcher
        }
    }

    private var back: some View {
        Button { dismiss() } label: {
            Label("Back", systemImage: "chevron.backward").labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
        }.fixedSize()
    }

    private var switcher: some View {
        Button { switching = true } label: {
            HStack(spacing: 4) {
                Text(title).font(.headline).lineLimit(verticalSize == .compact ? 1 : 2)
                    .fixedSize(horizontal: false, vertical: true)
                Image(systemName: "chevron.down").imageScale(.small)
            }
            .frame(minWidth: 44, minHeight: 44)
        }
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
            Label("Workspace menu", systemImage: "ellipsis").labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
        }.fixedSize()
    }

    private func timeline(_ page: TranscriptPage) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if page.read.nextRangeRequest != nil {
                    Button("Load earlier messages") {
                        Task { await store.open(older: true) }
                    }.frame(minHeight: 44).disabled(store.transcript.loading)
                }
                ForEach(page.groups) { group in
                    if group.entries.count >= 3 {
                        VStack(alignment: .leading, spacing: 8) {
                            disclosure(group.id, expanded: $expandedRuns) {
                                let kinds = Set(group.entries.compactMap { entry -> String? in
                                    entry.tool?.kind
                                }).sorted().joined(separator: ", ")
                                Label("\(group.entries.count) tools · \(kinds)", systemImage: "wrench.and.screwdriver")
                            }
                            if expandedRuns.contains(group.id) {
                                ForEach(group.entries) { entry in row(entry, page: page) }
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(group.entries) { entry in row(entry, page: page) }
                        }
                    }
                }
            }
            .scrollTargetLayout()
        }
        .contentMargins(16, for: .scrollContent)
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
        .overlay(alignment: .bottomTrailing) {
            if !atBottom {
                Button { position.scrollTo(edge: .bottom) } label: {
                    Label("Latest messages", systemImage: "arrow.down").labelStyle(.iconOnly)
                        .frame(minWidth: 44, minHeight: 44)
                }.buttonStyle(.borderedProminent).buttonBorderShape(.circle).padding()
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
        TranscriptRow(entry: entry, page: page, expanded: $expanded, copy: copy)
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
                    VStack(alignment: .leading) { literal(text) }.font(.body)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(12).background(.quaternary, in: .rect(cornerRadius: 12))
                }
            }
            .padding(.leading, 36).frame(maxWidth: .infinity, alignment: .trailing)
        case let .assistant(text, blocks):
            TranscriptMarkdown(blocks: blocks).frame(maxWidth: .infinity, alignment: .leading)
            if text.truncated { truncation(text.full) }
        case .tool(let tool):
            disclosure(entry.id, expanded: $expanded) {
                VStack(alignment: .leading) {
                    Label(tool.title, systemImage: "wrench")
                    if !tool.preview.isEmpty {
                        Text(verbatim: tool.preview).font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
            .accessibilityIdentifier("tool-" + entry.id)
            if expanded.contains(entry.id) {
                if tool.detail.truncated { truncation(tool.fullOutput, output: true) }
                if !tool.detail.visible.isEmpty {
                    Text(verbatim: tool.detail.visible).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let children = page.children[tool.callID] { nested(children) }
            }
            if let older = page.predecessors[entry.id] {
                Button("+\(older.count) more") { showingPrevious.toggle() }.frame(minHeight: 44)
                if showingPrevious { nested(older) }
            }
        case .thinking(let text):
            if let text {
                disclosure(entry.id, expanded: $expanded) { Label("Thinking", systemImage: "ellipsis.bubble") }
                if expanded.contains(entry.id) { literal(text) }
            } else { Label("Thinking (redacted)", systemImage: "lock").foregroundStyle(.secondary) }
        case .system(let text): literal(text).foregroundStyle(.secondary)
        case .question(let text):
            Label("Question", systemImage: "questionmark.bubble")
            literal(text)
        case let .notice(text, error):
            Label(error ? "Error" : "Warning", systemImage: error ? "xmark.octagon" : "exclamationmark.triangle")
                .font(.headline).foregroundStyle(error ? Color.red : Color.primary)
            literal(text)
        case let .mode(label, reason):
            if let reason {
                disclosure(entry.id, expanded: $expanded) { Text(verbatim: label) }
                if expanded.contains(entry.id) { literal(reason) }
            } else { Text(verbatim: label) }
        case .unsupported:
            Text("This message isn’t supported in this version").font(.callout).foregroundStyle(.secondary)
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
        VStack(alignment: .leading) {
            Text(output ? "Output truncated" : "Text truncated").font(.caption)
            Button(output ? "Copy full output" : "Copy full text") { copy(full) }.frame(minHeight: 44)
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

private func disclosure<Label: View>(_ id: String, expanded: Binding<Set<String>>,
                                     @ViewBuilder label: () -> Label) -> some View {
    Button {
        if !expanded.wrappedValue.insert(id).inserted { expanded.wrappedValue.remove(id) }
    } label: {
        HStack {
            label()
            Spacer()
            Image(systemName: expanded.wrappedValue.contains(id) ? "chevron.up" : "chevron.down").accessibilityHidden(true)
        }
        .frame(minHeight: 44).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityValue(expanded.wrappedValue.contains(id) ? "Expanded" : "Collapsed")
}
