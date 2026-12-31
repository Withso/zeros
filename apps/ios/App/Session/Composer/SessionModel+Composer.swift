import SwiftUI
import UIKit
import ZerosCore

extension ComposerPasteOffer {
    /// One for the whole app: a picture you don't want in this chat is still offered in the next.
    static let shared = ComposerPasteOffer()
}

extension SessionModel {
    // MARK: Lists

    var listsAsleep: Bool {
        isAsleep || work.starting || row?.state == .known(.starting) || row?.state == .known(.stopping)
    }

    var liveCommands: [SlashCommand] {
        guard canWrite, !listsAsleep, let saved = store.savedAgent, saved == agent else { return [] }
        return store.context.commands(for: saved)
    }

    func makePicking() -> ComposerPicking? {
        makeLoader().map { loader in
            let picking = ComposerPicking(loader: loader, agent: { [weak self] in self?.agent ?? "" },
                                          live: { [weak self] in self?.liveCommands ?? [] }, repository: nil,
                                          asleep: { [weak self] in self?.listsAsleep == true })
            picking.listenForCommands = { [weak self] in
                guard let self, canWrite, !listsAsleep, store.savedAgent == agent else { return nil }
                let events = await bridge.news()
                return Task { [weak self] in
                    for await event in events {
                        guard let self, !Task.isCancelled, !self.listsAsleep, self.canWrite else { return }
                        switch event {
                        case .session(_, let update, _, _):
                            let kind = update["sessionUpdate"]?.text
                            if kind == "available_commands_update" || kind == "turn_state" {
                                self.chat.takeContext(event, store: self.store)
                            }
                        case .disconnected(asleep: true):
                            self.store.context.expired()
                            return
                        default: break
                        }
                    }
                }
            }
            return picking
        }
    }

    /// Nil before the workspace's row was read.
    func makeLoader() -> ComposerListLoader? {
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
            guard let repository = row?.repositories?.first?.repository ?? row?.repository,
                  let url = URL(string: "https://github.com/\(repository)/pull/\(pill.value)") else { return nil }
            return { [weak self] in
                guard let self else { return }
                if hasPullRequest(pill.value, repository: repository) { showPullRequest() }
                else { UIApplication.shared.open(url) }
            }
        case .file, .folder: return { [weak self] in self?.showPath(pill) }
        case .command, .skill: return nil
        }
    }

    func hasPullRequest(_ number: String, repository: String) -> Bool {
        work.pulls.contains { pull in
            (pull.repository ?? row?.repository) == repository && pull.number.map(String.init) == number
        }
    }

    private func showPath(_ pill: ComposerPill) {
        guard sheet == nil, over == nil, cover == nil else { return }
        let writing = fieldFocused
        let draft = (composer.text, composer.selection, editing)
        fieldFocused = false
        if pill.kind == .folder {
            present("folder-" + pill.value) { ComposerFolderContents(pill: pill, model: self) }
        } else {
            open(file: pill.value)
        }
        if writing { pillReturn = draft }
    }

    /// Only the originating sheet can hand focus back. Presenting another sheet cancels the return.
    func closedPill() {
        defer { pillReturn = nil }
        guard let draft = pillReturn, sheet == nil, over == nil, cover == nil, pushed == nil,
              field.viewing == nil, !field.showsPhotos, !field.voice.active, canWrite,
              composer.text == draft.text, editing == draft.editing else { return }
        composer.selection = draft.selection
        fieldFocused = true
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

    func shouldBeginEditing(_ editor: UITextView) -> Bool {
        // UIKit can try to restore focus as the menu goes away.
        guard sheet?.id != "tools" else { return false }
        field.editor = editor
        return true
    }

    func showTools() {
        // Resign before presenting. The outgoing text view may never get another SwiftUI update.
        fieldFocused = false
        field.editor?.resignFirstResponder()
        let tools = work.tools
        present("tools") { SessionToolsSheet(model: self, tools: tools) }
    }

    func showLimits() {
        fieldFocused = false
        present("context") { SessionContextSheet(model: self) }
    }

    /// The agent's run in the workspace; nil while none is open, since nothing here starts one.
    fileprivate func openRun() async -> String? {
        guard let agent = store.savedAgent else { return nil }
        return try? await bridge.adopt(chatID: key.chatID, agent: agent, context: store.context).executionID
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

private struct SessionToolsSheet: View {
    let model: SessionModel
    let tools: WorkspaceTools
    @State private var attempt = 0
    @State private var signInFailed = false
    @State private var signingIn = false
    @Environment(\.scenePhase) private var phase

    private struct Read: Equatable {
        let chat: ChatCacheKey
        let asleep, online: Bool
        let attempt: Int
        let agent: String?
        let working: Bool
        let run: SessionBackground.Run
    }

    var body: some View {
        let asleep = model.listsAsleep, online = model.scope.chats.online
        let agent = model.store.savedAgent
        let list = tools.visible(in: model.key, agent: agent, live: online && !asleep)
        ZStack {
            if asleep && list == nil {
                SessionSheet(title: String(localized: "Tools")) { SessionAsleep(model: model) {} }
            } else if list == nil && !online {
                SessionSheet(title: String(localized: "Tools")) { QuietScreen(line: "You’re offline") }
            } else if list == nil && tools.failed {
                SessionSheet(title: String(localized: "Tools")) {
                    QuietScreen(line: "Couldn’t load tools", button: "Try again") { attempt += 1 }
                }
            } else if list == nil && !tools.idle {
                SessionSheet(title: String(localized: "Tools")) { SessionSheetLoader() }
            } else {
                ComposerToolsSheet(tools: list?.tools.map(ComposerTool.init) ?? [], note: note(list),
                                   sleeping: asleep ? model : nil, signIn: signIn)
            }
        }
        .task(id: Read(chat: model.key, asleep: asleep, online: online, attempt: attempt, agent: agent,
                       working: model.isWorking, run: model.chat.background.run)) {
            guard online else { return }
            signInFailed = false
            let workspace = model.workspace, store = model.workspaces
            await tools.read(model.key, agent: agent, open: store.chats(in: workspace).map(\.id), closed: model.closedChats.map(\.id),
                             server: { try await model.store.transport.chatTools($0) }, live: { await live() })
        }
        .onChange(of: phase) { _, now in
            if signingIn && now == .active { signingIn = false; attempt += 1 }
        }
    }

    private func note(_ list: ZerosCore.SessionToolList?) -> String? {
        if signInFailed { return String(localized: "Couldn’t start the sign-in") }
        guard let list else { return String(localized: "The tools show while the agent works.") }
        if let note = list.note, !note.isEmpty { return note }
        return list.tools.isEmpty ? String(localized: "No tools yet. Add them in Zeros on your Mac.") : nil
    }

    private func live() async -> WorkspaceTools.Stream? {
        guard !model.listsAsleep, let agent = model.store.savedAgent, let run = await model.openRun(),
              !Task.isCancelled, !model.listsAsleep, let loader = model.makeLoader() else { return nil }
        return await loader.tools(agent: agent, execution: run)
    }

    private func signIn(_ tool: ComposerTool) {
        guard let key = tool.signInID, let row = model.row else { return }
        let owner = model.scope.key, transport = model.store.transport
        Task {
            guard let page = try? await transport.toolSignIn(owner, server: key, repositories: row.toolRepositories), tools.valid else {
                signInFailed = true
                return
            }
            signingIn = true
            if !(await UIApplication.shared.open(page)) { signingIn = false; signInFailed = true }
        }
    }
}

private struct SessionContextSheet: View {
    let model: SessionModel
    @State private var checkedPlan = false
    @State private var run: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ComposerContextSheet(usage: model.store.context.usage(for: model.agentMenu?.now),
                             plan: plan, compact: canCompact ? { compact() } : nil)
            .task {
                let workspaces = model.workspaces, key = model.workspace
                if let read = workspaces.agentOptions(key), read.loading {
                    await read.waitForLoad()
                } else {
                    await workspaces.loadAgentOptions(key, again: true)
                }
                checkedPlan = true
            }
            .task {
                let store = model.store
                let events = await model.bridge.news()
                run = await model.openRun()
                guard !Task.isCancelled else { return }
                for await news in events { model.chat.takeContext(news, store: store) }
            }
    }

    private var plan: ComposerPlanUsage? {
        guard checkedPlan, model.workspaces.agentOptions(model.workspace)?.missed == false else { return nil }
        return .reading(model.agentOptions?.agent(model.agent))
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
