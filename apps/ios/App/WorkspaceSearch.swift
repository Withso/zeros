import SwiftUI
import ZerosCore

/// Search, the root screen's second place: what you opened last until you type, then every workspace that matches. It
/// looks through the lists this iPhone has loaded, so it works offline.
struct WorkspaceSearch: View {
    let scope: OrganizationStores
    let goHome: () -> Void
    @State private var query = ""
    @State private var repository: String?

    var body: some View {
        let store = scope.workspaces
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let repositories = store.usedRepositories
        // Once its last workspace leaves the list there is no chip to undo the choice with.
        let chosen = repositories.first { $0.lowercased() == repository?.lowercased() }
        let rows = words.isEmpty ? store.recent(in: chosen) : store.found(words, in: chosen)
        List {
            if words.isEmpty, !rows.isEmpty {
                Text("Recent").font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.secondary)
                    .accessibilityAddTraits(.isHeader)
                    .listRowInsets(EdgeInsets(top: 12, leading: 20, bottom: 4, trailing: 20))
                    .listRowSeparator(.hidden)
                    .listRowBackground(ZerosColor.canvas)
            }
            ForEach(rows, id: \.id) { WorkspaceRowLink(scope: scope, row: $0, showsRepository: true) }
        }
        .environment(\.defaultMinListRowHeight, 0)
        .listStyle(.plain)
        .contentMargins(.top, words.isEmpty ? 0 : 6, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.immediately)
        .background(ZerosColor.canvas)
        .overlay {
            switch store.home {
            case .loading: EmptyView()
            case .unavailable where rows.isEmpty:
                WorkspacesUnavailable(online: scope.chats.online) { await store.openHome(refresh: true) }
            case .rows, .empty, .onlyArchived, .unavailable: if !words.isEmpty, rows.isEmpty { SearchNothingFound(words: words) }
            }
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            if !repositories.isEmpty {
                RepositoryChips(repositories: repositories, chosen: chosen) { repository = $0 }
                    .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 2)
            }
        }
        .boardBottomBar { SearchBar(query: $query, goHome: goHome) }
    }
}

/// The search field over the bottom menu, which makes room for the keyboard. The bar holds the focus itself: held by the
/// screen around it, iOS 26 moves the focus but never says so, and the menu stays.
private struct SearchBar: View {
    @Binding var query: String
    let goHome: () -> Void
    @FocusState private var typing: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 10) {
            SearchField(query: $query, typing: $typing)
            if !typing {
                HomeMenu(place: .search) { place in
                    if place == .search { typing = true } else { goHome() }
                }
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: typing)
        // Back from a workspace the results show whole, not behind the keyboard again.
        .onDisappear { typing = false }
    }
}

/// The search field, where Home has its composer. While you type it is lower, above the keyboard, with a round × beside
/// it that clears it and closes the keyboard.
private struct SearchField: View {
    @Binding var query: String
    var typing: FocusState<Bool>.Binding

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 12) {
                Image("lucide-search").boardFont(18, relativeTo: .body).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
                // Secondary, not the board's quieter grey: on the glass the quieter grey fails the contrast audit.
                TextField("Search", text: $query,
                          prompt: Text("Agents and workspaces…").foregroundStyle(ZerosColor.secondary))
                    .focused(typing)
                    .foregroundStyle(ZerosColor.ink)
                    .tint(Color("accent"))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("search-field")
            }
            .padding(.horizontal, typing.wrappedValue ? 18 : 20)
            .frame(minHeight: typing.wrappedValue ? 52 : 60)
            .contentShape(.capsule)
            .onTapGesture { typing.wrappedValue = true }
            .glassEffect(.regular, in: .capsule)
            if typing.wrappedValue {
                Button {
                    query = ""
                    typing.wrappedValue = false
                } label: {
                    Image("lucide-x").boardFont(18, relativeTo: .body).foregroundStyle(ZerosColor.ink)
                        .frame(width: 52, height: 52)
                        .contentShape(.circle)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular, in: .circle)
                .accessibilityLabel("Close search")
                .accessibilityIdentifier("search-close")
            }
        }
        .padding(.horizontal, 14)
    }
}

/// One quiet line in the middle of the space, the only empty screen with an icon.
private struct SearchNothingFound: View {
    let words: String

    var body: some View {
        VStack(spacing: 12) {
            Image("lucide-search").boardFont(24.5, relativeTo: .body).foregroundStyle(ZerosColor.quiet)
                .accessibilityHidden(true)
            Text("No results for “\(words)”").font(.body).foregroundStyle(ZerosColor.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("search-nothing-found")
        }
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension WorkspaceStore {
    /// How many workspaces Search shows before you type.
    nonisolated static let mostRecent = 5

    /// The workspaces opened last on this iPhone, the latest first; where none was opened yet, those worked in last.
    func recent(in repository: String?) -> [CloudWorkspaceDocument] {
        let rows = searched(repository)
        let named = Dictionary(rows.map { ($0.id.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
        let opened = view.opened.compactMap { named[$0] }
        return Array((opened.isEmpty ? rows : opened).prefix(Self.mostRecent))
    }

    func found(_ words: String, in repository: String?) -> [CloudWorkspaceDocument] {
        searched(repository).filter { row in
            [row.title ?? row.name, row.name, row.repository, row.branch].contains { $0.localizedStandardContains(words) }
        }
    }

    private func searched(_ repository: String?) -> [CloudWorkspaceDocument] {
        let rows = documents(shownFilter)
        guard let repository = repository?.lowercased() else { return rows }
        return rows.filter { $0.repository.lowercased() == repository }
    }
}
