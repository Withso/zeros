import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The words and rows of helper agents and background tasks.
struct SessionHelpersTests {
    private func helper(_ id: String, _ state: SessionState = .running, line: String? = nil, started: Int? = 1_000,
                        background: Bool = true, task: String? = nil) -> SessionHelper {
        SessionHelper(id: id, name: id.capitalized, task: nil, state: state, line: line, startedAt: started, endedAt: nil,
                      inBackground: background, taskID: task, items: [], live: nil)
    }

    private func task(_ id: String, _ kind: SessionTask.Kind = .command, name: String = "Run it", command: String? = nil,
                      summary: String? = nil, due: Int? = nil) -> SessionTask {
        SessionTask(id: id, kind: kind, name: name, command: command, startedAt: 2_000, summary: summary, lastTool: nil, dueAt: due)
    }

    private func rows(_ helpers: [SessionHelper], _ tasks: [SessionTask], _ run: SessionBackground.Run = .live) -> SessionBackgroundRows {
        SessionBackgroundRows(helpers: Dictionary(uniqueKeysWithValues: helpers.map { ($0.id, $0) }), tasks: tasks, run: run)
    }

    @Test func theHeadCountsEachState() {
        #expect(SessionHelperWords.summary([.done, .running, .running, .failed]) == "1 done, 2 work, 1 failed")
        #expect(SessionHelperWords.summary([.running, .done]) == "1 done, 1 works")
        #expect(SessionHelperWords.summary([.done, .done]) == "2 done")
        #expect(SessionHelperWords.title(4) == "4 helpers")
    }

    @Test func theCardNamesWhatGoesOn() {
        #expect(SessionHelperWords.background(agents: 3, tasks: 0, folded: false) == "3 background agents")
        #expect(SessionHelperWords.background(agents: 0, tasks: 2, folded: true) == "2 background tasks")
        // Both kinds: the tasks have a title of their own, until one line stands for all.
        #expect(SessionHelperWords.background(agents: 2, tasks: 3, folded: false) == "2 background agents")
        #expect(SessionHelperWords.background(agents: 2, tasks: 3, folded: true) == "2 background agents, 3 tasks")
    }

    @Test func aTaskFindsItsHelper() {
        let rows = rows([helper("mac", line: "Reading run-stream.tsx", task: "a1")],
                        [task("a1", .agent, name: "Agent"), task("b1", command: "pnpm dev")])
        #expect(rows.agents == [.init(id: "a1", name: "Mac", line: "Reading run-stream.tsx", since: 2_000, opens: .helper("mac"))])
        #expect(rows.tasks == [.init(id: "b1", name: "pnpm dev", line: "Running", since: 2_000, opens: .task("b1"))])
    }

    @Test func anAgentWithoutItsHelperOpensTheTask() {
        let rows = rows([], [task("a1", .agent, name: "Mac", summary: "Reads the loader\nand more")])
        #expect(rows.agents == [.init(id: "a1", name: "Mac", line: "Reads the loader", since: 2_000, opens: .task("a1"))])
        #expect(self.rows([], [task("a1", .agent)]).agents.first?.line == "Works")
    }

    @Test func theWorkspaceDecidesWhatGoesOn() {
        // Its task is no longer listed: it ended, whatever its stored row still says.
        #expect(rows([helper("mac", task: "a1")], []).isEmpty)
        // Without an id there is only its own word, and that counts while the chat has a run.
        let own = helper("codex"), front = helper("front", background: false), over = helper("over", .done)
        #expect(rows([own, front, over], []).agents.map(\.id) == ["codex"])
        #expect(rows([own], [], .over).isEmpty && rows([own], [], .asleep).isEmpty && rows([own], [], .unknown).isEmpty)
        #expect(rows([helper("late", started: 9), helper("early", started: 3)], []).agents.map(\.id) == ["early", "late"])
    }

    /// The card stands there from the first picture, and its rows stay the same ones as the workspace answers.
    @Test func untilTheWorkspaceAnswersAHelperIsTakenAtItsWord() {
        let mac = helper("mac", line: "Reading run-stream.tsx", task: "a1"), over = helper("over", .done, task: "a2")
        let all = ["mac": mac, "over": over]
        let before = SessionBackgroundRows(helpers: all, tasks: [], run: .unknown, awaits: true)
        #expect(before.agents == [.init(id: "a1", name: "Mac", line: "Reading run-stream.tsx", since: 1_000, opens: .helper("mac"))])
        #expect(before.ids == rows([mac, over], [task("a1", .agent, name: "Agent")]).ids)
        #expect(rows([mac, over], []).isEmpty, "It says that nothing goes on")
    }

    @Test func aPlannedWakeUpOpensNothing() {
        let row = rows([], [task("w1", .wakeup, name: "Look again", due: 1_700_000_000_000)]).tasks[0]
        #expect(row.opens == .nothing && row.since == nil && row.line.hasPrefix("Starts at "))
    }
}
