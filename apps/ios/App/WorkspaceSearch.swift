import SwiftUI
import ZerosCore

/// Search, the bottom bar's second place: what you opened last until you type, then every workspace that matches. It
/// looks through the lists this iPhone has loaded, so it works offline.
struct WorkspaceSearch: View {
    let scope: OrganizationStores
    @Binding var place: HomePlace
    @State private var query = ""
    @State private var repository: String?
    @State private var safeBottom: CGFloat = 0
    @FocusState private var typing: Bool
    @State private var keyboard = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let store = scope.workspaces
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let repositories = store.usedRepositories
        // Once its last workspace leaves the list there is no chip to undo the choice with.
        let chosen = repositories.first { $0.lowercased() == repository?.lowercased() }
        let rows = words.isEmpty ? store.recent(in: chosen) : store.found(words, in: chosen)
        // Both: with a keyboard of its own the iPhone can keep the focus after its keyboard on the screen has gone.
        let covered = typing && keyboard
        List {
            if words.isEmpty, !rows.isEmpty {
                Text("Recent").font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.secondary).boardLine()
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
        .scrollEdgeEffectStyle(.soft, for: .top)
        .safeAreaBar(edge: .top, spacing: 0) {
            if !repositories.isEmpty {
                RepositoryChips(repositories: repositories, chosen: chosen) { repository = $0 }
                    .padding(.horizontal, 16).padding(.bottom, 2)
            }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            // Unseen under the keyboard, not taken away: made anew, its glass slides over from Home each time.
            PlaceBar(place: place, here: .search) { if $0 == .search { typing = true } else { place = $0 } }
                .padding(.bottom, ComposerSize.bottomGap(safeBottom))
                .opacity(covered ? 0 : 1)
                .accessibilityHidden(covered)
        }
        .scrollEdgeEffectHidden(true, for: .bottom)
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: covered)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
        .readsBottomInset(into: $safeBottom)
        // The bar would ride up on the keyboard while it fades. So the keyboard comes over the last rows, and scrolling
        // closes it.
        .ignoresSafeArea(.keyboard, edges: .bottom)
        // After it, so that these words stand in the middle of what the keyboard leaves free.
        .overlay {
            switch store.home {
            case .loading: EmptyView()
            case .unavailable where rows.isEmpty:
                WorkspacesUnavailable(online: scope.chats.online) { await store.openHome(refresh: true) }
            case .rows, .empty, .onlyArchived, .unavailable: if !words.isEmpty, rows.isEmpty { SearchNothingFound(words: words) }
            }
        }
        // Always there: folded away by scrolling, it stayed away after a workspace was opened from here.
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Agents and workspaces…")
        .searchFocused($typing)
        // The account button's row would fold away, and the chips and rows jumped up before the field got there.
        .searchPresentationToolbarBehavior(.avoidHidingContent)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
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
    func recent(in repository: String?, liveOnly: Bool = false) -> [CloudWorkspaceDocument] {
        let rows = searched(repository).filter { !liveOnly || $0.archivedAt == nil }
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
