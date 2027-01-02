import SwiftUI
import UIKit
import ZerosCore

extension SessionModel {
    func showWorkspaceDetails() { present("workspace-details") { [self] in SessionWorkspaceDetails(model: self) } }
}

/// What the workspace is made of. The branch copies with a tap; the repository and the pull request open on GitHub.
struct SessionWorkspaceDetails: View {
    let model: SessionModel

    var body: some View {
        // As high as the facts of one repository.
        SessionSheet(title: String(localized: "Workspace"), detents: [.fraction(0.61), .large]) {
            List {
                if let row = model.row {
                    ForEach(SessionSource.all(row, pulls: model.work.pulls)) { SessionSourceRows(source: $0) }
                    SessionWorkspaceRows(row: row, model: model)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .listSectionSpacing(14)
            .contentMargins(.top, 8, for: .scrollContent)
            .navigationSubtitle(Text(verbatim: SessionTitleMenu.title(model)))
        }
        .tint(ZerosColor.ink)
        .task {
            for pull in model.work.pulls where pull.pull == nil { await pull.read() }
        }
        .accessibilityIdentifier("workspace-details")
    }
}

/// One repository of the workspace, with its branch and pull request.
struct SessionSource: Identifiable {
    let repository: String
    let branch: String
    let base: String
    let pull: PullRequestWork?
    var id: String { repository }

    /// `pulls`: one per repository, in the workspace's own order.
    @MainActor static func all(_ row: CloudWorkspaceDocument, pulls: [PullRequestWork]) -> [Self] {
        guard let all = row.repositories, all.count > 1 else {
            return [Self(repository: row.repository, branch: row.github?.branch ?? row.branch, base: row.baseBranch, pull: pulls.first)]
        }
        return all.map { one in
            Self(repository: one.repository, branch: one.github?.branch ?? one.branch, base: one.baseBranch,
                 pull: pulls.first { $0.repository == one.repository })
        }
    }

    var page: URL? { URL(string: "https://github.com/\(repository)") }

    /// "#1598, open".
    @MainActor var request: String? {
        guard let pull, let number = pull.number, let stage = pull.stage else { return nil }
        let state = switch stage {
        case .merged: String(localized: "merged")
        case .closed: String(localized: "closed")
        case .draft: String(localized: "draft")
        default: String(localized: "open")
        }
        return "#\(number), \(state)"
    }
}

private struct SessionSourceRows: View {
    let source: SessionSource

    var body: some View {
        Section {
            Group {
                SessionLinkRow(title: "Repository", value: source.repository.repositoryName, url: source.page)
                SessionBranchRow(branch: source.branch)
                SessionFactRow(title: "Started from", value: source.base)
                if let request = source.request { SessionLinkRow(title: "Pull request", value: request, url: source.pull?.url) }
            }
            .sessionSheetRow()
        }
        .listSectionSeparator(.hidden)
    }
}

private struct SessionWorkspaceRows: View {
    let row: CloudWorkspaceDocument
    let model: SessionModel
    /// Who made it, once known. Another person's name is read first.
    @State private var maker: String?

    private var made: Date? { CloudWorkspaceDocument.instant(row.createdAt) }
    private var isYours: Bool { row.creatorUserId == model.workspace.account.accountID }

    var body: some View {
        Section {
            Group {
                if let state = SessionWorkspaceWords.state(row) { SessionFactRow(title: "State", value: state) }
                SessionFactRow(title: "Runs in", value: String(localized: "Zeros Cloud"))
                if let who = isYours ? String(localized: "You") : maker { SessionFactRow(title: "Made by", value: who) }
                if let made { SessionFactRow(title: "Made on", value: SessionDay.moment(made)) }
            }
            .sessionSheetRow()
        }
        .listSectionSeparator(.hidden)
        .task(id: row.creatorUserId) {
            guard !isYours, let creator = row.creatorUserId else { return }
            maker = await model.workspaces.memberName(creator) ?? String(localized: "A teammate")
        }
    }
}

enum SessionWorkspaceWords {
    static func state(_ row: CloudWorkspaceDocument) -> String? {
        if row.archivedAt != nil { return String(localized: "Archived") }
        return switch row.state {
        case .known(.running): String(localized: "Awake")
        case .known(.stopped): String(localized: "Asleep")
        case .known(.creating), .known(.starting): String(localized: "Starting…")
        case .known(.stopping): String(localized: "Going to sleep…")
        case .known(.deleting), .known(.deleted): String(localized: "Deleted")
        case .known(.failed): String(localized: "Failed")
        default: nil
        }
    }
}

/// One fact: its name, and its value at the right, below it where large text needs the room.
private struct SessionFactRow: View {
    let title: LocalizedStringKey
    let value: String
    var image: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        LabeledContent {
            HStack(spacing: 6) {
                Text(verbatim: value).foregroundStyle(ZerosColor.secondary)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2).truncationMode(.middle)
                if let image {
                    Image(image).font(.footnote).foregroundStyle(ZerosColor.secondary).contentTransition(.opacity)
                        .accessibilityHidden(true)
                }
            }
        } label: {
            Text(title).foregroundStyle(ZerosColor.ink)
        }
        .font(.body)
        .padding(.vertical, 12).frame(minHeight: 50).contentShape(.rect)
    }
}

private struct SessionLinkRow: View {
    let title: LocalizedStringKey
    let value: String
    let url: URL?

    var body: some View {
        if let url {
            Link(destination: url) { SessionFactRow(title: title, value: value, image: "lucide-arrow-up-right") }
                .buttonStyle(.plain)
                .accessibilityHint("Opens GitHub")
        } else {
            SessionFactRow(title: title, value: value)
        }
    }
}

private struct SessionBranchRow: View {
    let branch: String
    @State private var copied = 0

    var body: some View {
        Button {
            UIPasteboard.general.setItems([["public.utf8-plain-text": branch]], options: [.localOnly: true])
            AccessibilityNotification.Announcement(String(localized: "Copied")).post()
            copied += 1
        } label: {
            SessionFactRow(title: "Branch", value: branch, image: copied > 0 ? "lucide-check" : "lucide-copy")
        }
        .buttonStyle(.plain)
        .accessibilityHint("Copies the branch’s name")
        .task(id: copied) {
            guard copied > 0 else { return }
            do { try await Task.sleep(for: SessionNotice.duration(.seconds(2))) } catch { return }
            copied = 0
        }
    }
}
