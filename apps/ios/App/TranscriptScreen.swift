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
    private var title: String { store.metadata.map(sessionTitle) ?? String(localized: "Untitled session") }

    var body: some View {
        VStack(spacing: 0) {
            header
            if case .unavailableInThisVersion = workspaces.detail(key)?.value {
                Label("Not available in this version", systemImage: "lock")
            } else if workspaces.document(key)?.archivedAt != nil {
                Label("This workspace is archived", systemImage: "archivebox")
            }
            if store.transcript.failed {
                Button("Couldn’t load chat. Try again") { Task { await store.open(older: store.requestedOlder) } }
            }
            if let page = store.transcript.value {
                if page.read.snapshot?.messageCount == 0 {
                    ContentUnavailableView("No messages yet", systemImage: "text.bubble")
                } else {
                    timeline(page)
                }
            } else if !store.transcript.failed {
                ProgressView("Loading chat").frame(maxHeight: .infinity)
            }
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
                            UIPasteboard.general.setItems([["public.utf8-plain-text":
                                current.groups.flatMap(\.entries).map(\.copyText).joined(separator: "\n\n")]],
                                options: [.localOnly: true])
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
                                    if case let .tool(_, kind, _) = entry.content { return kind }
                                    return nil
                                }).sorted().joined(separator: ", ")
                                Label("\(group.entries.count) tools · \(kinds)", systemImage: "wrench.and.screwdriver")
                            }
                            if expandedRuns.contains(group.id) {
                                ForEach(group.entries) { entry in message(entry) }
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(group.entries) { entry in message(entry) }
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
        .refreshable { await store.open() }
        .accessibilityIdentifier("transcript-timeline")
    }

    private func disclosure<Label: View>(_ id: String, expanded: Binding<Set<String>>,
                                         @ViewBuilder label: () -> Label) -> some View {
        Button {
            if !expanded.wrappedValue.insert(id).inserted { expanded.wrappedValue.remove(id) }
        } label: {
            HStack {
                label()
                Spacer()
                Image(systemName: expanded.wrappedValue.contains(id) ? "chevron.up" : "chevron.down")
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded.wrappedValue.contains(id) ? "Expanded" : "Collapsed")
    }

    @ViewBuilder private func message(_ entry: TranscriptEntry) -> some View {
        switch entry.content {
        case .user(let text):
            Text(verbatim: text).font(.body).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(12).background(.quaternary, in: .rect(cornerRadius: 12))
                .padding(.leading, 36).frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(_, let blocks):
            TranscriptMarkdown(blocks: blocks).frame(maxWidth: .infinity, alignment: .leading)
        case let .tool(title, _, detail):
            disclosure(entry.id, expanded: $expanded) {
                VStack(alignment: .leading) {
                    Label(title, systemImage: "wrench")
                    Text(verbatim: String(detail.prefix(while: { !$0.isNewline }))).font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary).lineLimit(1)
                }
                .frame(minHeight: 44)
            }
            .accessibilityIdentifier("tool-" + entry.id)
            if expanded.contains(entry.id) {
                Text(verbatim: detail).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .other(let text):
            Text(verbatim: text).font(.callout).textSelection(.enabled)
        }
    }
}
