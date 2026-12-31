import Foundation
import SwiftUI
import ZerosCore

/// Asks the workspace over its live connection. The bridge does it; tests script the answers.
nonisolated protocol SessionTaskCalls: Sendable {
    func send(_ call: WorkspaceCall, timeout: Duration) async throws -> CloudJSONValue
}

extension WorkspaceBridge: SessionTaskCalls {}

extension SessionTaskCalls {
    /// Tools, Context and task reads can each discover a different execution of this chat.
    @MainActor func adopt(chatID: String, agent: String, context: SessionContextReadings?) async throws -> SessionRun {
        do {
            let run = SessionRun(try await send(.adopt(chatID: chatID, agent: agent), timeout: .seconds(15)))
            if let id = run.executionID { context?.opened(id) }
            return run
        } catch WorkspaceRequestFailure.refused(code: "session-expired", let message) {
            context?.expired()
            throw WorkspaceRequestFailure.refused(code: "session-expired", message: message)
        }
    }
}

/// What is known of a chat's background work beside its list of tasks.
nonisolated struct SessionBackground: Equatable, Sendable {
    enum Run: Equatable, Sendable {
        /// Not asked yet, or the connection has been away for a while.
        case unknown
        /// The chat has a run, and the list of its tasks is the workspace's last word.
        case live
        /// Nothing of this chat runs.
        case over
        /// The workspace sleeps, which ended whatever ran.
        case asleep
    }

    var run = Run.unknown
    /// The connection broke while tasks were going on: what became of them is still to be asked.
    var owed = false
    /// Stored rows that say a task runs although the workspace knows of none: an earlier run left them behind, so they
    /// are no reason to ask again.
    var leftovers: Set<String> = []
    /// The workspace has said once what goes on, or can't be asked.
    var heard = false
    /// You folded the card. It stays so while the chat is open.
    var folded = false
}

/// When the phone listens for a chat's background tasks. A connection costs battery, so there must be something to hear:
/// a turn that runs, a task that went on when last heard of, or a stored one the workspace hasn't been asked about.
nonisolated enum SessionTaskWatch: Equatable, Sendable {
    case rest
    /// The workspace doesn't run, so nothing goes on in it. Listening would only ask again and again whether it does.
    case asleep
    case listen(agent: String)

    static func of(state: CloudWorkspaceState?, agent: String?, turnRuns: Bool, tasksGoOn: Bool,
                   stored: @autoclosure () -> Set<String>, _ background: SessionBackground) -> Self {
        switch state {
        case .running?: break
        case nil, .creating?, .starting?: return .rest
        default: return .asleep
        }
        guard let agent else { return .rest }
        let hears = turnRuns || tasksGoOn || background.owed || !stored().isSubset(of: background.leftovers)
        return hears ? .listen(agent: agent) : .rest
    }
}

extension SessionModel {
    var taskWatch: SessionTaskWatch {
        let live = store.sender.shownLive
        var state: CloudWorkspaceState?
        if case .known(let known)? = row?.state { state = known }
        return .of(state: state, agent: canWrite ? store.savedAgent : nil, turnRuns: live == .working || live == .waiting,
                   tasksGoOn: !chat.tasks.isEmpty, stored: storedTasks, chat.background)
    }

    /// The workspace is asked for the first time what goes on. Until it answers its stored rows are taken at their word, or
    /// a helper at work stood in the chat as done for a moment.
    var awaitsTasks: Bool {
        guard !chat.background.heard, case .listen = taskWatch else { return false }
        return true
    }

    /// The stored rows of background tasks that haven't settled.
    fileprivate var storedTasks: Set<String> {
        guard let page else { return [] }
        let all = [page.groups.flatMap(\.entries)] + page.children.values
        return Set(all.joined().lazy.filter { $0.tool.map { $0.row.toolKind == "background_task" && $0.row.isOpen } ?? false }.map(\.id))
    }
}

extension SessionChat {
    /// Usage does not name a model. Match the turn to its opening message, never to
    /// the draft or to the workspace's possibly older chat summary.
    func takeContext(_ news: WorkspaceNews, store: ChatStore) {
        guard case .session(_, _, let source, _) = news, let source, source == store.savedAgent else { return }
        store.context.take(news, for: contextChoice(store))
    }

    private func contextChoice(_ store: ChatStore) -> AgentChoice? {
        let sender = store.sender, sent = sender.deliveredChoice
        let active = store.context.turnID ?? sent?.userMessageId
        guard let id = active ?? (sender.atWork ? nil : sender.stopOpening()?.id) else { return nil }
        if let turn = page?.turns[id], let agent = turn.agent, let model = turn.model {
            return AgentChoice(agent: agent, model: model, permissionMode: "")
        }
        guard let sent, sent.userMessageId == id, let model = sent.model else { return nil }
        return AgentChoice(agent: sent.agentId, model: model, permissionMode: "")
    }

    /// Keeps `tasks` as the workspace says, while there is something to hear and until the caller lets go of it.
    func followTasks(_ model: SessionModel) async {
        switch model.taskWatch {
        case .rest: return
        case .asleep:
            model.store.context.expired()
            loseTasks(.asleep)
        case .listen(let agent):
            let bridge = model.bridge, chatID = model.key.chatID
            await follow(await bridge.news(), chatID: chatID, agent: agent, calls: bridge, store: model.store) { [weak model] in
                model?.storedTasks ?? []
            }
        }
    }

    /// `patience`: how long the last list stays while the connection is away.
    func follow(_ news: AsyncStream<WorkspaceNews>, chatID: String, agent: String, calls: any SessionTaskCalls,
                patience: Duration = .seconds(30), store: ChatStore? = nil, stored: () -> Set<String>) async {
        var fading: Task<Void, Never>?
        defer { fading?.cancel() }
        for await item in news {
            switch item {
            case .connected:
                fading?.cancel()
                await load(chatID: chatID, agent: agent, calls: calls, context: store?.context, stored: stored)
            case .session(let chat, let update, _, _):
                guard chat == chatID else { continue }
                if let store { takeContext(item, store: store) }
                guard let list = SessionTaskList(update: update) else {
                    // Whatever it says, a run of this chat says it.
                    if background.run == .over { background.run = .live }
                    continue
                }
                // The run began after the connection: its id is needed to read and stop these.
                if executionID == nil, !list.tasks.isEmpty {
                    await load(chatID: chatID, agent: agent, calls: calls, context: store?.context, stored: stored)
                } else {
                    take(list, .live, stored: stored)
                }
            case .disconnected(asleep: true):
                fading?.cancel()
                store?.context.expired()
                loseTasks(.asleep)
            case .disconnected(asleep: false):
                fading?.cancel()
                fading = Task { [weak self] in
                    guard (try? await Task.sleep(for: patience)) != nil else { return }
                    self?.loseTasks(.unknown)
                }
            case .changed: continue
            }
        }
        // It may not connect any more, or the caller left: then the list stays for when it comes back.
        if !Task.isCancelled { loseTasks(.unknown) }
    }

    /// Reads what goes on now. `adoptOnly`: a chat without a run stays without one.
    private func load(chatID: String, agent: String, calls: any SessionTaskCalls, context: SessionContextReadings?,
                      stored: () -> Set<String>) async {
        for wait in [Duration.seconds(2), .seconds(4), nil] {
            do {
                let run = try await calls.adopt(chatID: chatID, agent: agent, context: context)
                executionID = run.executionID
                return take(run.list, .live, stored: stored)
            } catch WorkspaceRequestFailure.refused(code: "session-expired", _) {
                executionID = nil
                return take(SessionTaskList(), .over, stored: stored)
            } catch WorkspaceRequestFailure.refused {
                // The workspace is still starting.
                guard let wait, (try? await Task.sleep(for: wait)) != nil else { return }
            } catch {
                // The connection broke: the next one asks again.
                return
            }
        }
    }

    private func take(_ list: SessionTaskList, _ run: SessionBackground.Run, stored: () -> Set<String>) {
        if tasks != list.tasks { tasks = list.tasks }
        if waitsForTasks != list.waiting { waitsForTasks = list.waiting }
        var next = background
        next.run = run
        next.heard = true
        next.owed = false
        if list.tasks.isEmpty { next.leftovers.formUnion(stored()) }
        if background != next { background = next }
    }

    private func loseTasks(_ run: SessionBackground.Run) {
        var next = background
        next.run = run
        next.heard = true
        next.owed = run == .unknown && (background.owed || !tasks.isEmpty)
        if background != next { background = next }
        if !tasks.isEmpty { tasks = [] }
        if waitsForTasks { waitsForTasks = false }
        executionID = nil
    }
}

nonisolated extension WorkspaceCall {
    static func adopt(chatID: String, agent: String) -> Self {
        Self("AGENT_LOAD_SESSION", ["agentId": .string(agent), "chatId": .string(chatID), "adoptOnly": .bool(true)], reads: true)
    }
}

/// Listens while the chat is on screen, and lets go in the background.
private struct SessionTaskFollower: ViewModifier {
    let model: SessionModel
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        let watch = scenePhase == .background ? .rest : model.taskWatch
        content
            .task(id: watch) { if watch != .rest { await model.chat.followTasks(model) } }
            .task(id: watch) { if watch != .rest { await model.chat.followRows(model) } }
    }
}

extension View {
    /// Keeps `model.chat.tasks` and its newest rows up to date from here. One view of an open session does it.
    func sessionFollowsTasks(_ model: SessionModel) -> some View { modifier(SessionTaskFollower(model: model)) }
}
