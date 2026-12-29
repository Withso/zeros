import Foundation
import Observation
import ZerosCore

/// A setup and its output belong to one repository and one attempt, across all chats of the workspace.
@MainActor @Observable
final class SetupWork {
    enum Stage: Equatable { case running(since: Date), failed }

    private struct Attempt: Hashable {
        let repository: String
        let start: Int
    }

    @ObservationIgnored private let workspaceID: String
    @ObservationIgnored private let ask: @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue
    @ObservationIgnored private let document: () -> CloudWorkspaceDocument?
    @ObservationIgnored private let saved: SavedCopy?
    @ObservationIgnored private var restoring: Task<Void, Never>?
    private var retries: [String: Int] = [:]
    private var reports: [String: (attempt: Attempt, info: SetupInfo, lines: [String])] = [:]
    private(set) var asleep = false
    private(set) var missed = false
    var giving = false

    init(workspaceID: String, saved: SavedCopy? = nil, document: @escaping () -> CloudWorkspaceDocument?,
         ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspaceID = workspaceID
        self.document = document
        self.ask = ask
        self.saved = saved
        if let saved {
            restoring = Task { [weak self] in
                let starts = await saved.setupRetries(in: workspaceID)
                self?.retries = starts
            }
        }
    }

    private var attempts: [(attempt: Attempt, stage: Stage?)] {
        guard let row = document() else { return [] }
        let repositories = row.repositories ?? []
        let setups = repositories.isEmpty ? [(row.repository, row.setup)] : repositories.map { ($0.repository, $0.setup) }
        return setups.compactMap { repository, status in
            guard let status else { return nil }
            let start = max(status.startedAt, retries[repository] ?? 0)
            let attempt = Attempt(repository: repository, start: start)
            let reported = reports[repository]
            let state = reported?.attempt == attempt ? reported?.info.state : nil
            if start == status.startedAt && status.state == "succeeded" || state == .known(.passed) {
                return (attempt, nil)
            }
            if state == .known(.failed) || start == status.startedAt && status.state == "failed" {
                return (attempt, .failed)
            }
            // A hard stop is "interrupted" in the workspace and "stopped" in live output.
            if state == .known(.stopped) || (start == status.startedAt && status.state == "interrupted") {
                return (attempt, retries[repository] == start ? .failed : nil)
            }
            if start > status.startedAt || status.state == "running" || state == .known(.running) {
                return (attempt, .running(since: Date(timeIntervalSince1970: Double(start) / 1000)))
            }
            return (attempt, nil)
        }
    }

    /// The workspace-level setup describes just the first checkout. Keep the document's repository order.
    private var selected: (attempt: Attempt, stage: Stage?)? {
        let all = attempts
        return all.first { $0.stage == .failed || ($0.stage != nil && retries[$0.attempt.repository] == $0.attempt.start) }
            ?? all.first { $0.stage != nil } ?? all.first
    }

    var stage: Stage? { selected?.stage }
    var repository: String? { selected?.attempt.repository }
    func followRetry() async {
        await restoring?.value
        if let attempt = selected?.attempt, retries[attempt.repository] == attempt.start { await follow() }
    }

    var info: SetupInfo? {
        guard let attempt = selected?.attempt, let report = reports[attempt.repository], report.attempt == attempt else { return nil }
        return report.info
    }
    var lines: [String] {
        guard let attempt = selected?.attempt, let report = reports[attempt.repository], report.attempt == attempt else { return [] }
        return report.lines
    }

    func follow() async {
        while !Task.isCancelled {
            await read()
            guard case .running = stage, !asleep, info != nil else { return }
            do { try await Task.sleep(for: missed ? .seconds(4) : .milliseconds(900)) } catch { return }
        }
    }

    func read() async {
        await restoring?.value
        guard let attempt = selected?.attempt else { return }
        do {
            let next = try await SetupInfo(answer: ask("workspace.setupInfo", [
                "workspaceId": .string(workspaceID), "repository": .string(attempt.repository)
            ]))
            guard selected?.attempt == attempt else { return }
            if next != info { reports[attempt.repository] = (attempt, next, SetupLog.lines(next.log ?? "")) }
            (asleep, missed) = (false, false)
        } catch is CancellationError {
        } catch {
            guard selected?.attempt == attempt else { return }
            asleep = error as? WorkspaceRequestFailure == .asleep
            missed = !asleep
        }
    }

    /// Only an older workspace that explicitly refused the operation needs the agent.
    func retryTask() async -> AgentTask? {
        await restoring?.value
        guard let attempt = selected?.attempt, stage == .failed else { return nil }
        do {
            let answer = try await ask("workspace.rerunSetup", [
                "workspaceId": .string(workspaceID), "repository": .string(attempt.repository),
                "expectedStartedAt": .integer(Int64(attempt.start))
            ])
            guard case .integer(let next) = answer.objectValue?["startedAt"], next > attempt.start else { return nil }
            retries[attempt.repository] = Int(next)
            await saved?.save(setupRetries: retries, in: workspaceID)
            await read()
        } catch let WorkspaceRequestFailure.refused(code, message) {
            let unknown = code == "CLOUD_V2_UNSUPPORTED" ||
                (code == "VALIDATION_FAILED" && message == "unknown workspace op: workspace.rerunSetup")
            guard unknown, attempt == selected?.attempt else { return nil }
            let fallback = await task()
            if attempt == selected?.attempt, stage == .failed { return fallback }
        } catch { }
        return nil
    }

    func task() async -> AgentTask {
        if info == nil { await read() }
        return .fixSetup(command: info?.command, log: info?.log ?? "")
    }
}
