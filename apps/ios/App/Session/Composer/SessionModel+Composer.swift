import SwiftUI
import UIKit
import ZerosCore

extension ComposerPasteOffer {
    /// One for the whole app: a picture you don't want in this chat is still offered in the next.
    static let shared = ComposerPasteOffer()
}

extension SessionModel {
    // MARK: Lists

    func makePicking() -> ComposerPicking? {
        makeLoader().map { loader in
            ComposerPicking(loader: loader, agent: { [weak self] in self?.agent ?? "" }, live: { [] }, repository: nil)
        }
    }

    /// Nil before the workspace's row was read.
    fileprivate func makeLoader() -> ComposerListLoader? {
        guard let row else { return nil }
        let bridge = bridge, transport = store.transport, account = workspace.account
        return ComposerListLoader(api: transport.api, workspace: row, live: { op, params, timeout in
            do { return try await bridge.request(op, params, timeout: timeout) } catch WorkspaceRequestFailure.refused(let code, let message) {
                throw WorkspaceRefusal(code: code, message: message)
            }
        }, fetch: { try await transport.pullRequests($0, account) })
    }

    // MARK: A pill

    /// What "Open" on a pill does; nil when there is nothing to open.
    func opening(_ pill: ComposerPill) -> (() -> Void)? {
        switch pill.kind {
        case .pullRequest:
            guard let repository = row?.repository, let url = URL(string: "https://github.com/\(repository)/pull/\(pill.value)") else { return nil }
            return { UIApplication.shared.open(url) }
        case .file: return { [weak self] in self?.showFile(pill.value) }
        case .folder, .command, .skill: return nil
        }
    }

    private func showFile(_ path: String) {
        fieldFocused = false
        present("file-" + path) { SessionPillFileSheet(path: path, requests: self.requests) }
    }

    // MARK: Another chat

    /// Reads what was said there from the server, so its workspace may sleep.
    func bring(_ chats: [String]) {
        let transport = store.transport
        for id in chats {
            guard let (key, summary) = found(id) else { continue }
            composer.addChat(id, title: summary.text("title"), firstPrompt: summary.text("firstPrompt"),
                             folder: workspaces.document(key.workspace)?.name, messageCount: summary.historyCache?.messageCount) {
                try await transport.range(key, request: $0).result
            }
        }
    }

    private func found(_ id: String) -> (ChatCacheKey, CloudChatSummary)? {
        for row in workspaces.documents {
            let key = scope.key.workspace(row.id)
            if let summary = workspaces.sessions(in: key)?.value?.chats.first(where: { $0.id == id }) {
                return (ChatCacheKey(workspace: key, chatID: id), summary)
            }
        }
        return nil
    }

    fileprivate func chats(of row: CloudWorkspaceDocument) -> [ComposerChat] {
        let list = workspaces.sessions(in: scope.key.workspace(row.id))?.value
        let deleted = Set(list?.chatDeletions ?? [])
        let repository = row.repository.split(separator: "/").last.map(String.init) ?? row.repository
        let chats = (list?.chats ?? []).filter { chat in
            chat.id != key.chatID && !deleted.contains(chat.id) && chat.historyCache?.messageCount != 0
        }
        return chats.map { chat -> ComposerChat in
            let title = ChatTranscriptDocument.label(title: chat.text("title"), firstPrompt: chat.text("firstPrompt"))
            let used = chat.time("updatedAt") ?? chat.time("lastMessageAt") ?? chat.time("createdAt") ?? .distantPast
            return ComposerChat(id: chat.id, title: title, repository: repository, usedAt: used)
        }
        .sorted { $0.usedAt > $1.usedAt }
    }

    // MARK: The share sheet

    /// This chat as other apps' share sheet offers it. One the server doesn't know yet isn't offered.
    var shared: SharedChat? {
        guard canWrite, let chat = store.metadata, let row else { return nil }
        return SharedChat(key: key, title: ChatTranscriptDocument.label(title: chat.text("title"), firstPrompt: chat.text("firstPrompt")),
                          repository: row.repository.split(separator: "/").last.map(String.init) ?? row.repository,
                          workspace: row.name, usedAt: Date())
    }

    // MARK: Tools and context

    func showTools() {
        fieldFocused = false
        present("tools") { SessionToolsSheet(model: self) }
    }

    func showLimits() {
        fieldFocused = false
        present("context") { SessionContextSheet(model: self) }
    }

    /// The agent's run in the workspace; nil while none is open, since nothing here starts one.
    fileprivate func openRun() async -> String? {
        guard let agent = store.savedAgent else { return nil }
        let call = WorkspaceCall("AGENT_LOAD_SESSION", ["agentId": .string(agent), "chatId": .string(key.chatID), "adoptOnly": true],
                                 reads: true)
        guard let answer = try? await bridge.send(call, timeout: .seconds(15)) else { return nil }
        guard case .object(let fields) = answer, case .string(let run) = fields["executionId"] else { return nil }
        return run
    }
}

private extension CloudChatSummary {
    func text(_ field: String) -> String? {
        if case .string(let words) = fields[field], !words.isEmpty { words } else { nil }
    }

    func time(_ field: String) -> Date? {
        switch fields[field] {
        case .integer(let milliseconds): Date(timeIntervalSince1970: Double(milliseconds) / 1000)
        case .number(let milliseconds): Date(timeIntervalSince1970: milliseconds / 1000)
        case .string(let words): try? Date(words, strategy: .iso8601)
        default: nil
        }
    }
}

/// "Add a chat", with the chats of this workspace and of those you used last.
struct SessionChatsToAdd: View {
    let model: SessionModel
    /// Each has to be asked for its own list.
    private static let others = 12

    private var rows: [CloudWorkspaceDocument] {
        Array(model.workspaces.documents.filter { $0.id != model.workspace.workspaceID && $0.archivedAt == nil }.prefix(Self.others))
    }

    var body: some View {
        ComposerChatsSheet(here: model.row.map(model.chats(of:)) ?? [],
                           elsewhere: rows.flatMap(model.chats(of:)).sorted { $0.usedAt > $1.usedAt }) { model.bring($0) }
            .task {
                let workspaces = model.workspaces, keys = rows.map { model.scope.key.workspace($0.id) }, here = model.workspace
                await withTaskGroup(of: Void.self) { group in
                    for key in [here] + keys { group.addTask { await workspaces.loadSessions(in: key) } }
                }
            }
    }
}

/// A file of the workspace, to read.
private struct SessionPillFileSheet: View {
    let path: String
    let requests: any WorkspaceRequests
    @State private var text: String?
    @State private var problem: String?

    var body: some View {
        SessionSheet(title: (path as NSString).lastPathComponent) {
            ScrollView {
                if let text {
                    Text(verbatim: text).font(.custom("GeistMono-Regular", size: 13, relativeTo: .footnote))
                        .foregroundStyle(ZerosColor.ink).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(20)
                } else if let problem {
                    Text(verbatim: problem).font(.body).foregroundStyle(ZerosColor.secondary)
                        .frame(maxWidth: .infinity).padding(.top, 120)
                } else {
                    ProgressView().padding(.top, 120)
                }
            }
        }
        .task {
            do {
                let answer = try await requests.request("file.read", ["path": .string(path)], timeout: .seconds(20))
                if case .object(let fields) = answer, case .string(let words) = fields["content"] { text = words } else {
                    problem = String(localized: "This file can’t be shown")
                }
            } catch WorkspaceRequestFailure.asleep {
                problem = String(localized: "The workspace is asleep")
            } catch { problem = String(localized: "Couldn’t open this file") }
        }
    }
}

private struct SessionToolsSheet: View {
    let model: SessionModel
    @State private var tools: [ComposerTool] = []
    @State private var note: String?

    var body: some View {
        ComposerToolsSheet(tools: tools, note: note, signIn: signIn)
            .task { await read() }
    }

    private func read() async {
        guard let agent = model.store.savedAgent, let run = await model.openRun() else {
            note = String(localized: "The tools show while the agent works.")
            return
        }
        guard let loader = model.makeLoader() else { return }
        for await state in await loader.tools(agent: agent, execution: run) {
            switch state {
            case .loading: continue
            case .rows(let list), .empty(let list): (tools, note) = (list.tools.map(ComposerTool.init), list.note)
            case .failed: note = String(localized: "Couldn’t load the tools")
            }
        }
    }

    private func signIn(_ tool: ComposerTool) {
        let owner = model.scope.key, transport = model.store.transport
        Task {
            guard let page = try? await transport.toolSignIn(owner, server: tool.id) else {
                note = String(localized: "Couldn’t start the sign-in")
                return
            }
            await UIApplication.shared.open(page)
        }
    }
}

private struct SessionContextSheet: View {
    let model: SessionModel
    @State private var usage: SessionUsage?
    @State private var run: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ComposerContextSheet(usage: usage, compact: canCompact ? { compact() } : nil)
            .task {
                run = await model.openRun()
                for await news in await model.bridge.news() {
                    guard case .session(let chat, let update) = news, chat == nil || chat == model.key.chatID else { continue }
                    var now = usage ?? SessionUsage()
                    if now.take(.object(update)) { usage = now }
                }
            }
    }

    private var canCompact: Bool {
        guard !model.isWorking, let agent = model.store.savedAgent else { return false }
        return agent == CloudAgentID.claude.rawValue || (agent == CloudAgentID.codex.rawValue && run != nil)
    }

    private func compact() {
        dismiss()
        guard let agent = model.store.savedAgent else { return }
        let bridge = model.bridge, run = run, model = model
        Task {
            if let run {
                let call = WorkspaceCall("AGENT_COMPACT", ["agentId": .string(agent), "sessionId": .string(run), "executionId": .string(run)],
                                         reads: false)
                // Its answer is the row in the chat; only a refusal comes back.
                do { _ = try await bridge.send(call, timeout: .seconds(10)) } catch WorkspaceRequestFailure.refused(_, let message) {
                    model.composer.note = .words(message.isEmpty ? String(localized: "Couldn’t compact this chat") : message)
                } catch {}
            } else if let options = model.sendOptions {
                // Claude takes it as a command when it reads it.
                try? await model.store.sender.send("/compact", options: options)
            }
        }
    }
}
