import Foundation
import Observation
import ZerosCore

/// What a background task prints, read again while someone looks at it, and its stop.
@MainActor @Observable
final class SessionTaskOutput {
    enum Ending: Equatable { case finished, stopped }
    enum Stop: Equatable { case no, asked, failed }

    private(set) var text = SessionTaskText()
    /// Only the end of a long output comes.
    private(set) var cut = false
    /// The first answer is here, so an empty text means that nothing was printed.
    private(set) var isRead = false
    /// This agent can't show what its tasks print.
    private(set) var unreadable = false
    private(set) var ending: Ending?
    private(set) var stop = Stop.no

    @ObservationIgnored private let task: String
    @ObservationIgnored private let chatID: String
    @ObservationIgnored private let agent: String
    @ObservationIgnored private let context: SessionContextReadings?
    @ObservationIgnored private let calls: any SessionTaskCalls
    @ObservationIgnored private let pause: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private var executionID: String?
    @ObservationIgnored private var raw = ""

    init(task: String, chatID: String, agent: String, executionID: String?, calls: any SessionTaskCalls,
         context: SessionContextReadings? = nil,
         pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.task = task
        self.chatID = chatID
        self.agent = agent
        self.executionID = executionID
        self.calls = calls
        self.context = context
        self.pause = pause
    }

    /// Reads every second, and more seldom while nothing new comes, until the task ends or the caller lets go. A task that
    /// ended is read once more, for its last words.
    func follow() async {
        var wait = Duration.seconds(1)
        while !Task.isCancelled, !unreadable {
            let new = await read()
            guard ending == nil, !Task.isCancelled else { return }
            wait = new ? .seconds(1) : min(wait * 2, .seconds(5))
            guard (try? await pause(wait)) != nil else { return }
        }
    }

    /// The task left the workspace's list, or the workspace fell asleep.
    func end(_ ending: Ending) {
        guard self.ending == nil else { return }
        // It went while its stop was under way.
        self.ending = stop == .asked ? .stopped : ending
        stop = .no
    }

    /// Stopping twice does no harm, so after a lost answer you can try again.
    func stopTask() async {
        guard stop != .asked, ending == nil else { return }
        stop = .asked
        let accepted = await ask("AGENT_STOP_BACKGROUND_TASK", reads: false, timeout: .seconds(30))
        guard ending == nil else { return }
        if case .success = accepted { end(.stopped) } else { stop = .failed }
    }

    // MARK: Asking

    /// Whether something new came.
    private func read() async -> Bool {
        switch await ask("AGENT_BACKGROUND_TASK_OUTPUT", reads: true, timeout: .seconds(15)) {
        case .success(let answer):
            let fields = answer.objectValue ?? [:], output = fields["output"]?.text ?? ""
            if !isRead { isRead = true }
            guard output != raw else { return false }
            raw = output
            cut = fields["truncated"] == .bool(true)
            text = await Self.parse(output)
            return true
        case .failure(WorkspaceRequestFailure.refused(code: "CLOUD_V2_UNSUPPORTED", _)): unreadable = true
        case .failure: break
        }
        return false
    }

    @concurrent private nonisolated static func parse(_ output: String) async -> SessionTaskText { SessionTaskText(output) }

    /// The run's id may be old, after a restart of the agent: then it is asked for once more. A chat without a run has no
    /// tasks either.
    private func ask(_ type: String, reads: Bool, timeout: Duration) async -> Result<CloudJSONValue, any Error> {
        do {
            if executionID == nil { try await findRun() }
            do {
                return .success(try await send(type, reads: reads, timeout: timeout))
            } catch WorkspaceRequestFailure.refused(code: "session-expired", _) {
                try await findRun()
                return .success(try await send(type, reads: reads, timeout: timeout))
            }
        } catch {
            return .failure(error)
        }
    }

    private func send(_ type: String, reads: Bool, timeout: Duration) async throws -> CloudJSONValue {
        let run = CloudJSONValue.string(executionID ?? "")
        return try await calls.send(WorkspaceCall(type, ["agentId": .string(agent), "sessionId": run, "executionId": run,
                                                         "taskId": .string(task)], reads: reads), timeout: timeout)
    }

    private func findRun() async throws {
        executionID = nil
        do {
            executionID = try await calls.adopt(chatID: chatID, agent: agent, context: context).executionID
        } catch WorkspaceRequestFailure.refused(code: "session-expired", let message) {
            end(.finished)
            throw WorkspaceRequestFailure.refused(code: "session-expired", message: message)
        }
    }
}
