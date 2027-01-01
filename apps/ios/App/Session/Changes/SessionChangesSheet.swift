import SwiftUI
import ZerosCore

struct SessionChangesPage: View {
    let model: SessionModel
    let pull: PullRequestWork?

    var body: some View {
        SessionChangesContent(model: model, failed: "Couldn’t load the changes", pull: pull) { list in
            SessionChangesList(model: model, changes: list, pull: pull)
        }
        .navigationTitle("Changes")
        .navigationBarTitleDisplayMode(.inline)
    }
}

nonisolated extension WorkspaceChanges {
    var knownAdditions: Int? { files.allSatisfy { $0.additions != nil } ? additions : nil }
    var knownDeletions: Int? { files.allSatisfy { $0.deletions != nil } ? deletions : nil }

    func only(_ repository: String?) -> WorkspaceChanges {
        guard let repository else { return self }
        return WorkspaceChanges(files.filter { $0.repository == repository })
    }
}

/// What needs the list of changed files, or why there is none. Asking for it never starts the workspace's computer.
struct SessionChangesContent<Content: View>: View {
    let model: SessionModel
    let failed: LocalizedStringKey
    let pull: PullRequestWork?
    @ViewBuilder let content: (WorkspaceChanges) -> Content

    var body: some View {
        let changes = model.work.changes
        ZStack {
            if let list = changes.files(for: pull), !model.isArchived, !model.isViewOnly, !model.isAsleep {
                content(list)
            } else if model.isArchived {
                QuietScreen(line: "The workspace is archived")
            } else if model.isViewOnly {
                QuietScreen(line: "Only people who can write here see the changes")
            } else if model.isAsleep || changes.asleep && !changes.list.loading {
                SessionAsleep(model: model) { await changes.load(again: true) }
            } else if !model.scope.chats.online {
                QuietScreen(line: "You’re offline")
            } else if changes.list.failed || !model.canWrite || model.row?.state != .known(.running) {
                QuietScreen(line: failed, button: "Try again") { Task { await changes.load(again: true) } }
            } else {
                SessionSheetLoader()
            }
        }
        .task {
            guard model.canWrite, model.scope.chats.online, model.row?.state == .known(.running) else { return }
            await changes.refresh()
        }
    }
}

private struct SessionChangesList: View {
    let model: SessionModel
    let changes: WorkspaceChanges
    let pull: PullRequestWork?

    var body: some View {
        if changes.files.isEmpty {
            QuietScreen(line: "No changes yet")
        } else {
            List {
                ForEach(changes.folders) { folder in
                    Section {
                        ForEach(folder.files) { file in
                            NavigationLink {
                                SessionFilePage(model: model, path: file.path, pull: pull)
                            } label: { SessionChangedFileRow(file: file) }
                                .listRowSeparator(.hidden)
                                .listRowBackground(Color.clear)
                                .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                                .accessibilityIdentifier("changed-file")
                        }
                    } header: {
                        SessionListHeader(title: folder.path.isEmpty ? model.repositoryName : folder.path)
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSeparator(.hidden)
            .environment(\.defaultMinListRowHeight, 48)
            .refreshable {
                guard model.scope.chats.online, model.canWrite else { return }
                await model.work.changes.load(again: true)
                if pull?.newWork == true { await pull?.read(again: true) }
            }
            .navigationSubtitle(Text(verbatim: SessionChangeWords.total(changes)))
        }
    }
}

extension SessionModel {
    /// For files beside no folder: the repository they are in.
    var repositoryName: String { row?.repository.split(separator: "/").last.map(String.init) ?? "" }
}

nonisolated enum SessionChangeWords {
    /// "7 files, 184 lines added, 197 removed". A side with nothing is left out.
    static func total(_ changes: WorkspaceChanges) -> String {
        let count = changes.files.count, added = changes.knownAdditions ?? 0, removed = changes.knownDeletions ?? 0
        var parts = [count == 1 ? String(localized: "1 file") : String(localized: "\(count) files")]
        if added > 0 { parts.append(added == 1 ? String(localized: "1 line added") : String(localized: "\(added) lines added")) }
        if removed > 0 {
            parts.append(added > 0 ? String(localized: "\(removed) removed")
                : removed == 1 ? String(localized: "1 line removed") : String(localized: "\(removed) lines removed"))
        }
        return parts.joined(separator: ", ")
    }

    static func letter(_ kind: ChangedFile.Kind) -> String {
        switch kind {
        case .modified: "M"
        case .added: "A"
        case .deleted: "D"
        case .renamed: "R"
        case .conflicted: "C"
        }
    }

    static func name(_ kind: ChangedFile.Kind) -> String {
        switch kind {
        case .modified: String(localized: "changed")
        case .added: String(localized: "new")
        case .deleted: String(localized: "deleted")
        case .renamed: String(localized: "renamed")
        case .conflicted: String(localized: "has conflicts")
        }
    }

    /// For VoiceOver: "ActivityLead.swift, changed, 6 lines added, 2 removed".
    static func spoken(_ file: ChangedFile, as label: String? = nil) -> String {
        var parts = [label ?? file.name, name(file.kind)]
        if let old = file.oldName { parts.append(String(localized: "was \(old)")) }
        if let added = file.additions, let removed = file.deletions, added + removed > 0 {
            parts.append(String(localized: "\(added) lines added, \(removed) removed"))
        }
        return parts.joined(separator: ", ")
    }
}

nonisolated extension ChangedFile {
    /// The name before it was renamed, where it is another one.
    var oldName: String? {
        guard kind == .renamed, let old = oldPath?.split(separator: "/").last.map(String.init), old != name else { return nil }
        return old
    }
}

private struct SessionChangedFileRow: View {
    let file: ChangedFile
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 10))
        HStack(spacing: 10) {
            Text(verbatim: SessionChangeWords.letter(file.kind)).boardFont(12, design: .monospaced, relativeTo: .caption)
                .foregroundStyle(file.tone).frame(minWidth: 14)
            layout {
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: file.name).font(.callout).foregroundStyle(ZerosColor.ink)
                    if let old = file.oldName { Text("was \(old)").font(.footnote).foregroundStyle(ZerosColor.secondary) }
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                SessionLineCounts(added: file.additions, removed: file.deletions)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: SessionChangeWords.spoken(file)))
    }
}

extension ChangedFile {
    /// Of its letter.
    var tone: Color {
        switch kind {
        case .added: ZerosColor.additionText
        case .deleted: ZerosColor.deletionText
        case .conflicted: Color("orange-text")
        case .modified, .renamed: Color("yellow-text")
        }
    }
}
