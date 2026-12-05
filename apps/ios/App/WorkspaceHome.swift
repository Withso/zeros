import SwiftUI
import ZerosCore

struct WorkspaceHome: View {
    let session: SessionStore
    let scope: OrganizationStores
    @State private var scrolling = false
    @State private var nearEnd = false
    @State private var accountSheet = false
    #if DEBUG
    @State private var diagnosticsSheet = false
    #endif

    var body: some View {
        @Bindable var store = scope.workspaces
        let rows = store.documents
        List {
            Section {
                ForEach(rows, id: \.id) { row in
                    NavigationLink(value: Route.workspace(scope.key.workspace(row.id))) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(row.title ?? row.name).font(.headline)
                            Text(row.repository).font(.subheadline)
                            Text(metadata(row)).font(.subheadline)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                        .padding(.vertical, 4)
                    }
                    .accessibilityIdentifier("workspace-" + row.id)
                }
                if store.page?.failed == true {
                    Button("Couldn’t load workspaces. Try again") { Task { await store.load() } }
                } else if store.page?.value == nil {
                    ProgressView("Loading workspaces")
                } else if store.page?.value?.nextCursor == nil && rows.isEmpty {
                    Text("No workspaces")
                }
            } header: {
                VStack(alignment: .leading) {
                    Text(AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "")?.displayName ?? "Zeros")
                    if store.isPersonal { Text("From the latest 200 workspaces, including archived.") }
                    else if session.native == nil { Text("Fixture data") }
                }
                .foregroundStyle(Color(uiColor: .label))
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.visibleRect.maxY >= geometry.contentSize.height
        } action: { _, visible in nearEnd = visible }
        .onScrollPhaseChange { _, phase in scrolling = phase == .interacting || phase == .decelerating }
        .task(id: PageTrigger(cursor: store.page?.value?.nextCursor, visible: nearEnd && scrolling)) {
            if nearEnd && scrolling && store.page?.failed != true { await store.load(next: true) }
        }
        .navigationTitle("Workspaces")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    if session.native != nil {
                        Button("Account") { accountSheet = true }
                        #if DEBUG
                        Button("Request counts") { diagnosticsSheet = true }
                        #endif
                    }
                    ForEach(session.organizations, id: \.id) { org in
                        Button { session.select(org.id) } label: {
                            if org.id == scope.key.organizationID { Label(org.name, systemImage: "checkmark") }
                            else { Text(org.name) }
                        }
                    }
                } label: {
                    Label(session.organizations.first(where: { $0.id == scope.key.organizationID })?.name ?? "",
                          systemImage: "person.crop.circle")
                }
                .accessibilityLabel("Organization")
                .accessibilityValue(session.organizations.first(where: { $0.id == scope.key.organizationID })?.name ?? "")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("Sort by", selection: $store.sort) {
                        Text("Recent activity").tag(WorkspaceSort.activity)
                        Text("Date created").tag(WorkspaceSort.creation)
                    }
                    Picker("Show", selection: $store.filter.archived) {
                        Text("Active").tag(CloudWorkspaceListQuery.Archived.exclude)
                        Text("Archived").tag(CloudWorkspaceListQuery.Archived.only)
                        Text("All").tag(CloudWorkspaceListQuery.Archived.include)
                    }
                    if !store.isPersonal { Toggle("Mine only", isOn: $store.filter.mine) }
                } label: { Label("Sort and filter", systemImage: "line.3.horizontal.decrease") }
            }
        }
        .safeAreaInset(edge: .bottom, alignment: .trailing) {
            HStack {
                if store.page?.value?.nextCursor != nil && store.page?.failed != true {
                    Button("Load more") { Task { await store.load(next: true) } }
                        .buttonStyle(.bordered)
                        .tint(Color(uiColor: .label))
                }
                Spacer()
                NavigationLink(value: Route.newWorkspace(scope.key)) {
                    Image(systemName: "plus").font(.title2).frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.circle)
                .accessibilityLabel("New Workspace")
            }
            .padding(.horizontal)
        }
        .refreshable { await store.load() }
        .sheet(isPresented: $accountSheet) {
            if let native = session.native { NativeAccountView(account: native) }
        }
        #if DEBUG
        .sheet(isPresented: $diagnosticsSheet) {
            let counts = session.native?.auth?.diagnostics.screenCounts ?? [:]
            NavigationStack {
                List(counts.keys.sorted(), id: \.self) { screen in
                    LabeledContent(screen, value: counts[screen, default: 0].formatted())
                }
                .navigationTitle("Requests by screen")
            }
        }
        #endif
    }

    private struct PageTrigger: Equatable { let cursor: String?; let visible: Bool }

    private func metadata(_ row: CloudWorkspaceDocument) -> String {
        func label<K>(_ value: CloudResponseValue<K>) -> String {
            switch value {
            case .known(let kind): String(localized: String.LocalizationValue(kind.rawValue.capitalized))
            case .unknown(let raw): raw
            }
        }
        return [label(row.state), row.viewerRole.map(label), row.activityDate?.formatted(.relative(presentation: .numeric))]
            .compactMap { $0 }.formatted(.list(type: .and, width: .narrow))
    }
}
