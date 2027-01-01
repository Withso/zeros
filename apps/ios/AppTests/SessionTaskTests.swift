import Foundation
import Testing
import ZerosCore
@testable import Zeros

private nonisolated func listed(_ ids: String...) -> CloudJSONValue {
    ["tasks": .array(ids.map { ["taskId": .string($0), "taskType": "local_bash", "name": "Tests", "command": "pnpm test", "startedAt": 5] })]
}

private nonisolated func loaded(_ ids: String..., run: String = "run") -> CloudJSONValue {
    ["executionId": .string(run), "response": ["backgroundTasks": ["tasks": .array(ids.map { ["taskId": .string($0), "name": "Tests"] })]]]
}

/// The workspace as a script: each frame's answers in turn, the last one again and again.
private actor TaskScript: SessionTaskCalls {
    private var answers: [String: [Result<CloudJSONValue, WorkspaceRequestFailure>]]
    private(set) var asked: [WorkspaceCall] = []
    private var held: [String: CheckedContinuation<Void, Never>] = [:]
    private var holding: Set<String> = []

    init(_ answers: [String: [Result<CloudJSONValue, WorkspaceRequestFailure>]]) { self.answers = answers }

    func send(_ call: WorkspaceCall, timeout: Duration) async throws -> CloudJSONValue {
        asked.append(call)
        if holding.contains(call.type) { await withCheckedContinuation { held[call.type] = $0 } }
        guard let next = answers[call.type]?.first else { throw WorkspaceRequestFailure.noAnswer(mayHaveRun: false) }
        if answers[call.type]?.count ?? 0 > 1 { answers[call.type]?.removeFirst() }
        return try next.get()
    }

    func hold(_ type: String) { holding.insert(type) }
    func release(_ type: String) {
        holding.remove(type)
        held.removeValue(forKey: type)?.resume()
    }
    func isHeld(_ type: String) -> Bool { held[type] != nil }
    var types: [String] { asked.map(\.type) }
}

private nonisolated let load = "AGENT_LOAD_SESSION", read = "AGENT_BACKGROUND_TASK_OUTPUT", stop = "AGENT_STOP_BACKGROUND_TASK"
private nonisolated let expired = Result<CloudJSONValue, WorkspaceRequestFailure>.failure(.refused(code: "session-expired", message: ""))

private nonisolated func printed(_ text: String, truncated: Bool = false) -> Result<CloudJSONValue, WorkspaceRequestFailure> {
    .success(["taskId": "t1", "output": .string(text), "totalBytes": 9, "truncated": .bool(truncated)])
}

/// What the workspace says about a chat's tasks.
struct SessionTaskListTests {
    @Test func readsEachKind() {
        let list = SessionTaskList(["tasks": [
            ["taskId": "a", "taskType": "local_bash", "name": "Run all tests", "command": "pnpm test:all", "startedAt": 10.0, "summary": " "],
            ["taskId": "b", "taskType": "local_agent", "name": "Mac", "subagentType": "Explore", "lastToolName": "Read"],
            ["taskId": "c", "taskType": "local_workflow", "name": "Audit"],
            ["taskId": "d", "taskType": "scheduled_wakeup", "name": "Look again", "scheduledFor": 99],
            ["taskId": "e", "command": "pnpm dev"], ["name": "no id"], "not a task", ["taskId": "a", "name": "again"],
        ]])
        #expect(list.tasks.map(\.id) == ["a", "b", "c", "d", "e"])
        #expect(list.tasks.map(\.kind) == [.command, .agent, .workflow, .wakeup, .command])
        #expect(list.tasks[0].startedAt == 10 && list.tasks[0].summary == nil && list.tasks[1].lastTool == "Read")
        #expect(list.tasks[3].dueAt == 99 && !list.tasks[3].canStop && list.tasks[4].name == "pnpm dev")
        #expect(list.tasks.map(\.hasOutput) == [true, false, false, false, true])
    }

    @Test func onlyAnUpdateOfTasksIsAList() {
        #expect(SessionTaskList(update: ["sessionUpdate": "agent_message_chunk"]) == nil)
        #expect(SessionTaskList(update: ["sessionUpdate": "background_tasks_update", "tasks": []])?.tasks == [])
        #expect(SessionTaskList(nil).tasks.isEmpty)
        // Nobody waits for nothing.
        #expect(SessionTaskList(["tasks": [["taskId": "a"]], "waiting": true]).waiting && !SessionTaskList(["tasks": [], "waiting": true]).waiting)
    }

    @Test func aShortCommandIsTheTitle() {
        func title(_ command: String?) -> String {
            SessionTask(id: "a", kind: .command, name: "Run all tests", command: command, startedAt: nil, summary: nil,
                        lastTool: nil, dueAt: nil).title
        }
        #expect(title("pnpm test:all") == "pnpm test:all" && title(nil) == "Run all tests")
        #expect(title("cd apps/ios\npnpm test") == "Run all tests")
        #expect(title("cd apps/ios && pnpm test:all --reporter=dot 2>&1 | tail") == "Run all tests")
    }

    @Test func theRunComesWithTheList() {
        let run = SessionRun(loaded("a", run: "run-7"))
        #expect(run.executionID == "run-7" && run.list.tasks.map(\.id) == ["a"])
        #expect(SessionRun(["sessionId": "old", "response": [:]]) == SessionRun(["executionId": "old", "response": [:]]))
    }
}

/// When the phone listens, and what it makes of what it hears.
@MainActor @Suite(.timeLimit(.minutes(1)))
struct SessionTaskWatchTests {
    private func watch(_ state: CloudWorkspaceState? = .running, agent: String? = "claude", turn: Bool = false,
                       tasks: Bool = false, stored: Set<String> = [], _ background: SessionBackground = .init()) -> SessionTaskWatch {
        .of(state: state, agent: agent, turnRuns: turn, tasksGoOn: tasks, stored: stored, background)
    }

    @Test func listensOnlyWhenThereIsSomethingToHear() {
        #expect(watch() == .rest)
        #expect(watch(turn: true) == .listen(agent: "claude"))
        #expect(watch(tasks: true) == .listen(agent: "claude"))
        #expect(watch(stored: ["row"]) == .listen(agent: "claude"))
        var background = SessionBackground()
        background.leftovers = ["row"]
        // The workspace has said that an old row means nothing.
        #expect(watch(stored: ["row"], background) == .rest)
        #expect(watch(stored: ["row", "new"], background) == .listen(agent: "claude"))
        background.owed = true
        #expect(watch(.running, background) == .listen(agent: "claude"))
    }

    @Test func neverListensToAWorkspaceThatDoesntRun() {
        #expect(watch(.stopped, turn: true, tasks: true) == .asleep && watch(.stopping, tasks: true) == .asleep)
        #expect(watch(.failed, tasks: true) == .asleep)
        #expect(watch(.starting, turn: true) == .rest && watch(nil, turn: true) == .rest)
        // A chat you may only read, or one without an agent.
        #expect(watch(agent: nil, turn: true) == .rest)
    }

    private struct Line {
        let chat: SessionChat
        let script: TaskScript
        let news: AsyncStream<WorkspaceNews>.Continuation
        let following: Task<Void, Never>

        @MainActor init(_ answers: [Result<CloudJSONValue, WorkspaceRequestFailure>], patience: Duration = .seconds(30),
                        stored: Set<String> = []) {
            let script = TaskScript([load: answers]), (stream, news) = AsyncStream<WorkspaceNews>.makeStream(), chat = SessionChat()
            self.chat = chat
            self.script = script
            self.news = news
            following = Task { await chat.follow(stream, chatID: "chat", agent: "claude", calls: script, patience: patience) { stored } }
        }

        @MainActor func until(_ done: () async -> Bool) async throws {
            while !(await done()) { try await Task.sleep(for: .milliseconds(2)) }
        }

        func say(_ tasks: CloudJSONValue, chat: String = "chat") {
            var update = tasks.objectValue ?? [:]
            update["sessionUpdate"] = "background_tasks_update"
            news.yield(.session(chatID: chat, update: update))
        }
    }

    @Test func advertisedCommandsFollowOnlyTheirChatAgentAndExecution() async throws {
        let server = SessionTestServer()
        await server.begin([])
        let screen = try SessionTestScreen(server, settings: .standard, agent: "claude", mode: "bypass", messages: 0)
        let store = screen.store, chat = SessionChat()
        func announce(_ name: String, id: String = "chat", agent: String = "claude", run: String = "run") throws {
            let data = Data(#"""
            {"type":"AGENT_SESSION_UPDATE","source":"engine","chatId":"\#(id)","executionId":"\#(run)","agentId":"\#(agent)",
             "notification":{"sessionId":"\#(run)","update":{"sessionUpdate":"available_commands_update",
             "availableCommands":[{"name":"\#(name)","kind":"command","description":"Use this command"}]}}}
            """#.utf8)
            guard case .news(let news) = try WorkspaceFrame.parse(data) else {
                Issue.record("Missing session update")
                return
            }
            chat.takeContext(news, store: store)
        }
        // The first update can arrive in an otherwise idle chat without an adoption.
        try announce("cost")
        try announce("other", id: "another")
        try announce("other", agent: "codex")
        try announce("other", run: "old")
        #expect(store.context.commands(for: "claude").map(\.name) == ["cost"])
        #expect(store.context.commands(for: "codex").isEmpty)
        try announce("fast")
        #expect(store.context.commands(for: "claude").map(\.name) == ["fast"])
        let calls = TaskScript([load: [.success(loaded(run: "next")), expired, .success(loaded(run: "third"))]])
        _ = try await calls.adopt(chatID: "chat", agent: "claude", context: store.context)
        chat.takeContext(.session(chatID: "chat", update: ["sessionUpdate": "turn_state", "state": "running"],
                                  agentID: "claude", executionID: "run"), store: store)
        try announce("cost")
        #expect(store.context.commands(for: "claude").isEmpty)
        try announce("cost", run: "next")
        #expect(store.context.commands(for: "claude").map(\.name) == ["cost"])
        do {
            _ = try await calls.adopt(chatID: "chat", agent: "claude", context: store.context)
            Issue.record("Expected the session to have expired")
        } catch WorkspaceRequestFailure.refused(code: "session-expired", _) {}
        try announce("cost", run: "next")
        try announce("fast", run: "third")
        #expect(store.context.commands(for: "claude").isEmpty)
        _ = try await calls.adopt(chatID: "chat", agent: "claude", context: store.context)
        try announce("fast", run: "third")
        #expect(store.context.commands(for: "claude").map(\.name) == ["fast"])
        let (stream, news) = AsyncStream<WorkspaceNews>.makeStream()
        news.yield(.disconnected(asleep: true))
        news.finish()
        await chat.follow(stream, chatID: "chat", agent: "claude", calls: TaskScript([:]), store: store) { [] }
        try announce("fast", run: "third")
        #expect(store.context.commands(for: "claude").isEmpty)
    }

    @Test func usageFollowsTheDeliveredTurnWhileTheSummaryStillNamesTheOldModel() async throws {
        let server = SessionTestServer()
        await server.begin([])
        let screen = try SessionTestScreen(server, settings: .standard, agent: "claude", mode: "bypass", messages: 0)
        let store = screen.store, old = try #require(store.lastRun)
        try await screen.sender.send("Next", options: SendOptions(model: "sonnet", speed: .fast))
        await screen.sender.posting?.value
        let sent = try #require(screen.sender.queue.delivered)
        let next = AgentChoice(agent: "claude", model: "sonnet", permissionMode: "bypass")
        store.picked = old
        #expect(store.sendOptions(nil)?.speed == .off)
        func update(_ id: String, used: Int64) async {
            let (stream, news) = AsyncStream<WorkspaceNews>.makeStream()
            news.yield(.session(chatID: "chat", update: ["sessionUpdate": "turn_state", "state": "running",
                "turnId": .string(id), "startedAt": 1], agentID: "claude", executionID: "run"))
            news.yield(.session(chatID: "chat", update: ["sessionUpdate": "usage_update", "used": .integer(used),
                "size": 100], agentID: "claude", executionID: "run"))
            news.finish()
            await SessionChat().follow(stream, chatID: "chat", agent: "claude", calls: TaskScript([:]), store: store) { [] }
        }
        await update(sent.id, used: 62)
        #expect(store.context.usage(for: old) == nil)
        #expect(store.context.usage(for: next)?.percent == 62)
        await update("unknown", used: 91)
        #expect(store.context.usage(for: old) == nil)
        #expect(store.context.usage(for: next)?.percent != 91)
    }

    @Test func aConnectionReadsTheListAndUpdatesReplaceIt() async throws {
        let line = Line([.success(loaded("a", "b"))])
        line.news.yield(.connected)
        try await line.until { line.chat.tasks.map(\.id) == ["a", "b"] }
        #expect(line.chat.executionID == "run" && line.chat.background.run == .live)
        let asked = await line.script.asked
        #expect(asked == [WorkspaceCall(load, ["agentId": "claude", "chatId": "chat", "adoptOnly": true], reads: true)])
        line.say(listed("c"), chat: "another")
        line.say(["tasks": [["taskId": "b"]], "waiting": true])
        try await line.until { line.chat.tasks.map(\.id) == ["b"] }
        #expect(line.chat.waitsForTasks)
        line.say(listed())
        try await line.until { line.chat.tasks.isEmpty }
        #expect(!line.chat.waitsForTasks)
        line.following.cancel()
    }

    @Test func aChatWithoutARunHasNoTasks() async throws {
        let line = Line([expired, .success(loaded("a"))], stored: ["old"])
        line.news.yield(.connected)
        #expect(!line.chat.background.heard)
        try await line.until { line.chat.background.run == .over }
        #expect(line.chat.background.heard)
        #expect(line.chat.background.leftovers == ["old"] && line.chat.tasks.isEmpty)
        // A run begins on the same connection: its id comes with another load.
        line.say(listed("a"))
        try await line.until { line.chat.tasks.map(\.id) == ["a"] }
        #expect(line.chat.executionID == "run")
        line.following.cancel()
    }

    @Test func theListStaysForAWhileWhenTheConnectionBreaks() async throws {
        let line = Line([.success(loaded("a"))], patience: .milliseconds(20))
        line.news.yield(.connected)
        try await line.until { !line.chat.tasks.isEmpty }
        line.news.yield(.disconnected(asleep: false))
        #expect(line.chat.tasks.count == 1)
        try await line.until { line.chat.tasks.isEmpty }
        // It isn't known what became of it, so the next connection is still wanted.
        #expect(line.chat.background.run == .unknown && line.chat.background.owed)
        line.news.yield(.connected)
        try await line.until { !line.chat.tasks.isEmpty }
        #expect(!line.chat.background.owed)
        line.following.cancel()
    }

    @Test func asleepNothingGoesOn() async throws {
        let line = Line([.success(loaded("a"))])
        line.news.yield(.connected)
        try await line.until { !line.chat.tasks.isEmpty }
        line.news.yield(.disconnected(asleep: true))
        try await line.until { line.chat.tasks.isEmpty }
        #expect(line.chat.background.run == .asleep && !line.chat.background.owed)
        line.following.cancel()
    }

    @Test func leavingTheScreenKeepsTheList() async throws {
        let line = Line([.success(loaded("a"))])
        line.news.yield(.connected)
        try await line.until { !line.chat.tasks.isEmpty }
        line.following.cancel()
        await line.following.value
        #expect(line.chat.tasks.count == 1)
    }
}

/// What a task prints, and its stop.
@MainActor @Suite(.timeLimit(.minutes(1)))
struct SessionTaskOutputTests {
    /// Runs on without waiting, a number of times, and notes how long it would have waited.
    private actor Waits {
        private(set) var times: [Duration] = []
        private let most: Int
        init(_ most: Int) { self.most = most }
        func wait(_ time: Duration) throws {
            guard times.count < most else { throw CancellationError() }
            times.append(time)
        }
    }

    private func output(_ script: TaskScript, _ waits: Waits = Waits(0), run: String? = "run") -> SessionTaskOutput {
        SessionTaskOutput(task: "t1", chatID: "chat", agent: "claude", executionID: run, calls: script) { try await waits.wait($0) }
    }

    @Test func readsAgainAndSlowsDownWhenNothingIsNew() async {
        let script = TaskScript([read: [printed("one"), printed("one\ntwo", truncated: true)]]), waits = Waits(6)
        let output = output(script, waits)
        await output.follow()
        #expect(output.text == SessionTaskText("one\ntwo") && output.cut && output.isRead && output.ending == nil)
        #expect(await waits.times == [1, 1, 2, 4, 5, 5].map { .seconds($0) })
        let first = await script.asked.first
        #expect(first == WorkspaceCall(read, ["agentId": "claude", "sessionId": "run", "executionId": "run", "taskId": "t1"], reads: true))
    }

    @Test func anOldRunIsFoundAgain() async {
        let script = TaskScript([read: [expired, printed("here")], load: [.success(loaded("t1", run: "new"))]])
        let output = output(script)
        await output.follow()
        #expect(output.text == SessionTaskText("here"))
        #expect(await script.types == [read, load, read])
        #expect(await script.asked.last?.fields["executionId"] == "new")
    }

    @Test func withoutARunTheTaskIsOver() async {
        let script = TaskScript([read: [expired], load: [expired]]), waits = Waits(3)
        let output = output(script, waits)
        await output.follow()
        #expect(output.ending == .finished && !output.isRead)
        #expect(await waits.times.isEmpty)
    }

    @Test func anEndedTaskIsReadOnceMore() async {
        let script = TaskScript([read: [printed("the end")]]), waits = Waits(3)
        let output = output(script, waits)
        output.end(.finished)
        await output.follow()
        #expect(output.text == SessionTaskText("the end") && output.ending == .finished)
        #expect(await script.types == [read])
        #expect(await waits.times.isEmpty)
    }

    @Test func aBrokenConnectionKeepsTheTextAndAnAgentThatCantIsNotAskedAgain() async {
        let broken = TaskScript([read: [printed("one"), .failure(.noAnswer(mayHaveRun: false))]]), waits = Waits(2)
        let kept = output(broken, waits)
        await kept.follow()
        #expect(kept.text == SessionTaskText("one") && kept.ending == nil && !kept.unreadable)
        let cannot = TaskScript([read: [.failure(.refused(code: "CLOUD_V2_UNSUPPORTED", message: ""))]])
        let never = output(cannot, Waits(5))
        await never.follow()
        #expect(never.unreadable)
        #expect(await cannot.types == [read])
    }

    @Test func aStopWaitsForItsAnswer() async throws {
        let script = TaskScript([stop: [.success(["taskId": "t1", "accepted": true])]])
        let output = output(script)
        await script.hold(stop)
        let stopping = Task { await output.stopTask() }
        while !(await script.isHeld(stop)) { try await Task.sleep(for: .milliseconds(2)) }
        #expect(output.stop == .asked)
        // A second tap sends nothing.
        await output.stopTask()
        await script.release(stop)
        await stopping.value
        #expect(output.ending == .stopped && output.stop == .no)
        let fields: [String: CloudJSONValue] = ["agentId": "claude", "sessionId": "run", "executionId": "run", "taskId": "t1"]
        #expect(await script.asked == [WorkspaceCall(stop, fields, reads: false)])
    }

    @Test func aFailedStopCanBeTriedAgain() async {
        let script = TaskScript([stop: [.failure(.noAnswer(mayHaveRun: true)), .success(["accepted": true])]])
        let output = output(script)
        await output.stopTask()
        #expect(output.stop == .failed && output.ending == nil)
        await output.stopTask()
        #expect(output.ending == .stopped)
    }

    @Test func aTaskThatEndsFirstWasFinished() async {
        let output = output(TaskScript([:]))
        output.end(.finished)
        output.end(.stopped)
        #expect(output.ending == .finished)
        await output.stopTask()
        #expect(output.ending == .finished && output.stop == .no)
    }
}

/// The few colours of what a task prints.
struct SessionTaskTextTests {
    @Test func ticksAreGreenAndPathsGrey() {
        let text = SessionTaskText("Sources/Core\n\u{1b}[32m✓\u{1b}[39m 388 passed\n  ✗ queue\n… settings\nread a/b now\n\n")
        #expect(text.lines == [
            [.init(text: "Sources/Core", tone: .quiet)],
            [.init(text: "✓", tone: .good), .init(text: " 388 passed", tone: .plain)],
            [.init(text: "  ✗", tone: .bad), .init(text: " queue", tone: .plain)],
            [.init(text: "… settings", tone: .quiet)],
            [.init(text: "read a/b now", tone: .plain)],
        ])
    }

    @Test func onlyTheLastDrawingOfALineStays() {
        #expect(SessionTaskText.plain("10%\r50%\r100%\r\nnext\r\n") == "100%\nnext\n")
        #expect(SessionTaskText.plain("\u{1b}]0;title\u{07}a\u{1b}[2Kb\u{1b}[1;31mc\u{1b}[0m") == "abc")
        #expect(SessionTaskText("").lines.isEmpty && SessionTaskText("\n \n").lines.isEmpty)
    }
}
