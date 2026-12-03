import SwiftUI
import ZerosCore

struct TranscriptScreen: View {
    let store: ChatStore
    let workspaces: WorkspaceStore
    let showStatus: () -> Void
    let select: (ChatCacheKey) -> Void
    @State private var switching = false
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var atBottom = true
    @Environment(\.dismiss) private var dismiss
    @ScaledMetric private var titleWidth = 230.0
    @State private var expanded: Set<String> = []
    @State private var expandedRuns: Set<String> = []

    private var key: ChatCacheKey.Workspace { store.key.workspace }
    private var title: String { store.metadata.map(sessionTitle) ?? String(localized: "Untitled session") }

    var body: some View {
        VStack(spacing: 0) {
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
        .toolbarVisibility(.hidden, for: .navigationBar)
        .safeAreaInset(edge: .top, spacing: 0) {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    Button { dismiss() } label: {
                        Label("Back", systemImage: "chevron.backward").labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    Button { switching = true } label: {
                        HStack(spacing: 4) {
                            Text(title).font(.headline).lineLimit(1).frame(maxWidth: titleWidth)
                            Image(systemName: "chevron.down").imageScale(.small)
                        }
                        .fixedSize().padding(.horizontal, 8).frame(minHeight: 44)
                    }
                    .accessibilityLabel(title)
                    .accessibilityHint("Switch sessions")
                    .accessibilityIdentifier("session-switcher")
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
                    }
                }
                .buttonStyle(.bordered).buttonBorderShape(.capsule)
                .tint(.primary).padding(.horizontal).padding(.vertical, 4)
            }.scrollIndicators(.hidden).background(.background)
        }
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
            .presentationDetents([.medium, .large])
        }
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
                            Button {
                                if !expandedRuns.insert(group.id).inserted { expandedRuns.remove(group.id) }
                            } label: {
                                let kinds = Set(group.entries.compactMap { entry -> String? in
                                    if case let .tool(_, kind, _) = entry.content { return kind }
                                    return nil
                                }).sorted().joined(separator: ", ")
                                HStack {
                                    Label("\(group.entries.count) tools · \(kinds)", systemImage: "wrench.and.screwdriver")
                                    Spacer()
                                    Image(systemName: expandedRuns.contains(group.id) ? "chevron.up" : "chevron.down")
                                        .accessibilityHidden(true)
                                }
                                .frame(minHeight: 44).contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityValue(expandedRuns.contains(group.id) ? "Expanded" : "Collapsed")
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
            .padding()
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollPosition($position, anchor: .top)
        .onAppear { position.scrollTo(edge: .bottom) }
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
    }

    private func binding(_ id: String, in ids: Binding<Set<String>>) -> Binding<Bool> {
        Binding(get: { ids.wrappedValue.contains(id) }, set: {
            if $0 { ids.wrappedValue.insert(id) } else { ids.wrappedValue.remove(id) }
        })
    }

    @ViewBuilder private func message(_ entry: TranscriptEntry) -> some View {
        switch entry.content {
        case .user(let text):
            Text(verbatim: text).textSelection(.enabled)
                .padding(12).background(.quaternary, in: .rect(cornerRadius: 12))
                .padding(.leading, 36).frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(_, let blocks):
            TranscriptMarkdown(blocks: blocks).frame(maxWidth: .infinity, alignment: .leading)
        case let .tool(title, _, detail):
            DisclosureGroup(isExpanded: binding(entry.id, in: $expanded)) {
                Text(verbatim: detail).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                VStack(alignment: .leading) {
                    Label(title, systemImage: "wrench")
                    Text(verbatim: String(detail.prefix(while: { !$0.isNewline }))).font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary).lineLimit(1)
                }
                .frame(minHeight: 44)
            }
            .accessibilityIdentifier("tool-" + entry.id)
        case .other(let text):
            Text(verbatim: text).font(.callout).textSelection(.enabled)
        }
    }
}
