#if DEBUG
import SwiftUI

struct NewWorkspace: View {
    let store: WorkspaceStore
    @State private var selection: RepositoryChoice?
    @State private var draft = ""
    @State private var sheet: Sheet?
    @State private var attachedText: String?
    @State private var pendingText = ""

    private enum Sheet: Int, Identifiable {
        case repositories, textAttachment
        var id: Self { self }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Spacer(minLength: 0)
            Button { sheet = .repositories } label: {
                Label(selection?.repository ?? String(localized: "Choose repository"), systemImage: "folder")
            }
            .accessibilityIdentifier("repository-chip")
            .buttonStyle(.bordered)
            if let attachedText {
                HStack {
                    Label(attachedText, systemImage: "text.page").lineLimit(2)
                    Spacer()
                    Button("Remove attachment", systemImage: "xmark.circle") { self.attachedText = nil }
                        .labelStyle(.iconOnly)
                        .frame(minWidth: 44, minHeight: 44)
                }
            }
            TextField("What do you want to work on?", text: $draft, axis: .vertical)
                .accessibilityIdentifier("workspace-draft")
                .lineLimit(1...8)
                .padding()
                .background(.background.secondary, in: .rect(cornerRadius: 18))
            HStack {
                Button("Attach text", systemImage: "paperclip") {
                    pendingText = attachedText ?? ""
                    sheet = .textAttachment
                }
                .labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
                Label("Codex", systemImage: "cpu")
                Spacer()
                Button("Send", systemImage: "arrow.up.circle.fill") {}
                    .disabled(true)
                    .accessibilityHint("Sending isn’t available in this preview.")
            }
            Text("Sending isn’t available in this preview.").font(.footnote)
        }
        .padding()
        .navigationTitle("New Workspace")
        .sheet(item: $sheet) { item in
            switch item {
            case .repositories:
                RepositoryPicker(store: store, selection: $selection)
            case .textAttachment:
                NavigationStack {
                    TextEditor(text: $pendingText)
                        .accessibilityLabel("Attachment text")
                        .padding()
                        .navigationTitle("Attach text")
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { sheet = nil } }
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Attach") { attachedText = pendingText; sheet = nil }
                                    .disabled(pendingText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                }
            }
        }
    }
}

private struct RepositoryPicker: View {
    let store: WorkspaceStore
    @Binding var selection: RepositoryChoice?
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
                        ForEach(matches) { row in
                            Button {
                                selection = row
                                dismiss()
                            } label: {
                                HStack {
                                    VStack(alignment: .leading) {
                                        Text(row.repository)
                                        if let branch = row.defaultBranch {
                                            Text(branch).font(.subheadline)
                                        }
                                    }
                                    Spacer()
                                    if selection?.id == row.id { Image(systemName: "checkmark").accessibilityHidden(true) }
                                }
                            }
                            .accessibilityAddTraits(selection?.id == row.id ? .isSelected : [])
                            .accessibilityIdentifier("repo-" + row.repository)
                        }
                        if rows.isEmpty { Text("No eligible repositories") }
                        else if matches.isEmpty { ContentUnavailableView.search(text: search) }
                    } else {
                        Text("No active Cloud Computer")
                    }
                case .rebuildRequired: Text("The Cloud Computer needs a rebuild.")
                case .preparing: Text("The Cloud Computer is preparing.")
                case nil:
                    if !store.repositories.failed { ProgressView("Loading repositories") }
                }
            }
            .navigationTitle("Repositories")
            .searchable(text: $search, prompt: "Search repositories")
            .toolbar { Button("Close") { dismiss() } }
        }
        .task { await store.loadRepositories() }
    }
}
#endif
