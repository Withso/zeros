import SwiftUI
import UIKit
import ZerosCore

extension View {
    /// What a session does for its workspace while it is on screen: it asks what needs a yes, and keeps the pull requests,
    /// the changed files and the list of chats up to date.
    func sessionWorkspace(_ model: SessionModel) -> some View { sessionFollowsWork(model).sessionQuestions(model) }

    /// Apple's alerts for what needs a yes: renaming and closing a chat, merging, archiving. A sheet has its own, because
    /// the screen below it can't show one while it is open. The screen's also keeps the chats up to date while it shows.
    func sessionQuestions(_ model: SessionModel, inSheet: Bool = false) -> some View {
        // On a view of their own, so that their tint reaches nothing else: it makes the words of the light button dark.
        background {
            Color.clear
                .modifier(SessionRenaming(model: model, inSheet: inSheet))
                .modifier(SessionClosing(model: model, inSheet: inSheet))
                .modifier(SessionMerging(model: model, inSheet: inSheet))
                .modifier(SessionArchiving(model: model, inSheet: inSheet))
                .modifier(SessionProblems(model: model, inSheet: inSheet))
                .tint(ZerosColor.ink)
        }
        .modifier(SessionOnScreen(model: inSheet ? nil : model))
    }
}

extension WorkspaceQuestion {
    fileprivate enum Kind { case rename, close, merge, archive }

    fileprivate var kind: Kind {
        switch self {
        case .rename: .rename
        case .close: .close
        case .merge: .merge
        case .archive: .archive
        }
    }
}

extension SessionModel {
    /// An alert for a question, open while it is asked here: over the sheet when one is open, else over the chat.
    fileprivate func asks(_ kind: WorkspaceQuestion.Kind, inSheet: Bool) -> Binding<Bool> {
        Binding { [self] in
            inSheet == (sheet != nil) && work.question?.kind == kind
        } set: { [self] shows in
            // Another question can have taken its place by now.
            if !shows, work.question?.kind == kind { work.question = nil }
        }
    }
}

private struct SessionRenaming: ViewModifier {
    let model: SessionModel
    let inSheet: Bool
    @State private var name = ""

    private var renamed: WorkspaceChat? { if case .rename(let chat)? = model.work.question { chat } else { nil } }

    func body(content: Content) -> some View {
        content
            .alert("Rename chat", isPresented: model.asks(.rename, inSheet: inSheet), presenting: renamed) { chat in
                TextField("Name", text: $name).submitLabel(.done)
                Button("Cancel", role: .cancel) {}
                Button("Save") { model.rename(chat, to: name) }
                    .keyboardShortcut(.defaultAction)
                    .disabled(CloudChatEdit.name(name) == nil)
            }
            .onChange(of: renamed, initial: true) { if let renamed { name = renamed.title ?? "" } }
            // The old name is selected, so that you can write at once.
            .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidBeginEditingNotification)) { note in
                guard renamed != nil, let field = note.object as? UITextField else { return }
                field.selectedTextRange = field.textRange(from: field.beginningOfDocument, to: field.endOfDocument)
            }
    }
}

private struct SessionClosing: ViewModifier {
    let model: SessionModel
    let inSheet: Bool

    private var closing: WorkspaceChat? { if case .close(let chat)? = model.work.question { chat } else { nil } }

    func body(content: Content) -> some View {
        content.alert("Close this chat?", isPresented: model.asks(.close, inSheet: inSheet), presenting: closing) { chat in
            Button("Cancel", role: .cancel) {}
            Button("Close") { Task { await model.closeNow(chat) } }.keyboardShortcut(.defaultAction)
        } message: { chat in
            model.hasAgentAtWork(chat)
                ? Text("The agent is still working. Closing stops it. You find the chat under Closed chats.")
                : Text("Your waiting messages are not sent. You find the chat under Closed chats.")
        }
    }
}

private struct SessionMerging: ViewModifier {
    let model: SessionModel
    let inSheet: Bool

    private var merging: PullRequestWork? {
        guard case .merge(let repository, _)? = model.work.question else { return nil }
        return model.work.pulls.first { $0.repository == repository }
    }

    func body(content: Content) -> some View {
        let pull = merging
        let revision: ReviewRevision? = if case .merge(_, let expected)? = model.work.question { expected } else { nil }
        // The title stays while the alert goes, when nothing is asked any more.
        content.alert((pull ?? model.work.pull).map(Self.title) ?? "", isPresented: model.asks(.merge, inSheet: inSheet), presenting: pull) { pull in
            Button("Cancel", role: .cancel) {}
            Button("Merge") { Task { await merge(pull, revision: revision) } }.keyboardShortcut(.defaultAction)
        } message: { Text(verbatim: Self.message($0)) }
    }

    static func title(_ pull: PullRequestWork) -> String {
        let number = pull.number.map { "#" + String($0) } ?? ""
        guard let base = pull.pull?.baseBranch, !base.isEmpty else { return String(localized: "Merge \(number)?") }
        return String(localized: "Merge \(number) into \(base)?")
    }

    /// Its name ends in a full stop before the next sentence, unless it has an end of its own.
    static func message(_ pull: PullRequestWork) -> String {
        let warning = String(localized: "This can’t be undone.")
        guard let name = pull.pull?.title, let last = name.last else { return warning }
        return name + (".!?…".contains(last) ? " " : ". ") + warning
    }

    private func merge(_ pull: PullRequestWork, revision: ReviewRevision?) async {
        let work = model.work
        guard let revision, revision == pull.reviewRevision else {
            work.problem = String(localized: "The pull request has changed. Look at it again first.")
            return
        }
        let merged = await pull.merge {
            revision == pull.reviewRevision && model.allows(.merge) && work.pulls.contains { $0 === pull }
        }
        if !merged { work.problem = pull.refusal }
    }
}

private struct SessionArchiving: ViewModifier {
    let model: SessionModel
    let inSheet: Bool

    func body(content: Content) -> some View {
        content.alert("Archive this workspace?", isPresented: model.asks(.archive, inSheet: inSheet)) {
            Button("Cancel", role: .cancel) {}
            Button("Archive") { Task { if model.allows(.archive) { await model.archive() } } }.keyboardShortcut(.defaultAction)
        } message: {
            model.hasAgentAtWork
                ? Text("The agent is still working. Archiving stops it. You find the workspace again under Archived.")
                : Text("You find it again under Archived.")
        }
    }
}

/// Why something didn't happen.
private struct SessionProblems: ViewModifier {
    let model: SessionModel
    let inSheet: Bool

    func body(content: Content) -> some View {
        let work = model.work
        content.alert("That didn’t work", isPresented: Binding {
            inSheet == (model.sheet != nil) && work.question == nil && work.problem != nil
        } set: { if !$0 { work.problem = nil } }, presenting: work.problem) { _ in
            Button("OK") {}.keyboardShortcut(.defaultAction)
        } message: { Text(verbatim: $0) }
    }
}

/// While a chat is on screen its finished turns count as seen, and the workspace's chats are read again when it opens
/// and when the app comes back: a rename or a closing on another device says nothing by itself.
private struct SessionOnScreen: ViewModifier {
    let model: SessionModel?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .onAppear { if let model { model.workspaces.showing(chat: model.key) } }
            .onDisappear { if let model { model.workspaces.left(chat: model.key) } }
            // Archived from here: its row left Home's list, and so does its chat.
            .onChange(of: model?.work.archived == true) { _, archived in
                guard archived else { return }
                model?.sheet = nil
                dismiss()
            }
            .task(id: scenePhase == .background) {
                guard let model, scenePhase != .background else { return }
                await model.workspaces.loadSessions(in: model.workspace, fresh: true)
            }
            #if DEBUG
            .task {
                guard let model, let sample = SessionSample.chosen else { return }
                if let question = sample.question {
                    if case .merge = question { await model.work.pull?.read() }
                    model.work.question = question
                }
                if let file = sample.file { model.showChanges(file: file) }
                // What is new doesn't come: the chat was read, and is read again in vain.
                guard sample.failing.contains(.news) else { return }
                while model.page == nil, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) }
                await model.store.open()
            }
            #endif
    }
}
