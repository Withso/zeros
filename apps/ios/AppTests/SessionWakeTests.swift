import Foundation
import SwiftUI
import Testing
import ZerosCore
@testable import Zeros

/// The button above the message field that wakes a sleeping workspace, and when using the field still does.
@MainActor struct SessionWakeTests {
    @MainActor private final class Held { var app: AppDependencies? }
    private let held = Held()

    private func open(_ fields: [String: CloudJSONValue], start: CloudJSONValue? = nil,
                      sends: [CloudSendOutcome] = []) async throws -> SessionModel {
        var sample = try #require(SessionSample.chats("asleep"))
        sample.workspace.merge(fields) { $1 }
        if let start { sample.answers["start"] = start }
        sample.sends = sends
        let app = AppDependencies(transport: SessionSampleTransport(sample, base: FixtureTransport()), credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: { .now }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope), workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)))
        held.app = app
        await store.open()
        return SessionModel(store: store, scope: scope)
    }

    private func time(in seconds: TimeInterval) -> CloudJSONValue {
        .string(Date().addingTimeInterval(seconds).formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    }

    /// Whether the workspace was asked to start, once everything that was begun had its turn.
    private func started(_ model: SessionModel) async throws -> Bool {
        try await Task.sleep(for: .milliseconds(60))
        let server = try #require(model.store.transport as? SessionSampleTransport)
        return await server.changes["state"] == "running"
    }

    private func change(_ model: SessionModel, _ fields: [String: CloudJSONValue]) async throws {
        let server = try #require(model.store.transport as? SessionSampleTransport)
        await server.change(fields)
        await model.workspaces.refresh(model.workspace)
    }

    @Test func aServerWithoutTheRulesChangesNothing() async throws {
        let model = try await open([:])
        #expect(model.isAsleep && model.wakeStage == nil && model.wakeTitle == "Start")
        model.useField()
        #expect(try await !started(model))
        #expect(model.wakeStage == nil && !SessionWakeLine.isShown(model))
    }

    @Test func aLetterWakesAfterTheWindowButRemovingLettersDoesNot() async throws {
        let model = try await open(["wakesOnUseUntil": time(in: -60)])
        model.composer.text = ComposerText("saved")
        model.typed(ComposerText("saved!"), model.composer.text)
        #expect(try await !started(model))
        for _ in 0..<10 { model.typed(ComposerText("saved"), ComposerText("saved!")) }
        #expect(try await started(model))
        #expect(model.composer.text == ComposerText("saved"))
    }

    @Test func typingCannotRetryARefusalOrStartForAReaderOrAnOlderServer() async throws {
        let model = try await open([:])
        model.draftInserted()
        #expect(try await !started(model))
        try await change(model, ["wakesOnUseUntil": .null, "readOnly": true])
        model.draftInserted()
        #expect(try await !started(model))
        try await change(model, ["readOnly": false, "errorCode": "worker_boot_timeout"])
        model.draftInserted()
        #expect(try await !started(model))
        #expect(await model.wake(alerts: false))
    }

    @Test func withNullOnlyTheButtonWakesIt() async throws {
        let model = try await open(["wakesOnUseUntil": .null])
        #expect(model.wakeStage == .asleep && SessionWakeLine.isShown(model) && model.wakeTitle == "Wake workspace")
        model.useField()
        #expect(try await !started(model))
        #expect(await model.wake(alerts: false))
        #expect(model.row?.state == .known(.running) && model.wakeStage == nil)
    }

    @Test func untilTheTimeUsingTheFieldWakesIt() async throws {
        let model = try await open(["wakesOnUseUntil": time(in: 600)])
        #expect(model.wakeStage == nil, "Looking never wakes it, and there is no button yet")
        #expect(try await !started(model))
        model.useField()
        model.useField()
        #expect(try await started(model))
        #expect(model.wakeStage == nil && model.work.problem == nil)
    }

    @Test func theButtonComesWhenTheTimeIsOver() async throws {
        let model = try await open(["wakesOnUseUntil": .null])
        try await change(model, ["wakesOnUseUntil": time(in: 1)])
        #expect(model.wakeStage == nil)
        await model.waitForUseToEnd()
        #expect(model.wakeStage == .asleep)
    }

    @Test(arguments: [(-0.5, true), (-10, false)])
    func aTapJustBeforeTheButtonCameStillCounts(_ late: TimeInterval, _ wakes: Bool) async throws {
        let model = try await open(["wakesOnUseUntil": .null])
        try await change(model, ["wakesOnUseUntil": time(in: late)])
        #expect(model.wakeStage == .asleep)
        model.useField()
        #expect(try await started(model) == wakes)
    }

    @Test func nullAloneNeverShowsTheButton() async throws {
        let model = try await open(["wakesOnUseUntil": .null])
        for state in ["stopping", "running", "deleting"] {
            try await change(model, ["state": .string(state)])
            #expect(model.wakeStage == nil, "\(state)")
        }
        try await change(model, ["state": "failed", "recoverable": false])
        #expect(model.wakeStage == nil)
        try await change(model, ["state": "stopped"])
        #expect(model.wakeStage == .asleep)
        try await change(model, ["archivedAt": "2026-01-01T09:00:00.000Z"])
        #expect(model.wakeStage == nil)
    }

    @Test func itSaysThatItWaitsUntilTheWorkspaceRuns() async throws {
        let model = try await open(["wakesOnUseUntil": .null])
        try await change(model, ["state": "starting"])
        #expect(model.wakeStage == .waiting)
        try await change(model, ["state": "running"])
        #expect(model.wakeStage == nil)
    }

    // MARK: Why it didn't start

    private var codes: [String] {
        Array(SessionStartFailure.errors.keys) + Array(SessionStartFailure.kept.keys) + Array(SessionStartFailure.creatorIsGone) + ["of_a_newer_server"]
    }

    @Test func itSaysWhyAndNeverToGiveUpWorkThatIsKept() async throws {
        let model = try await open([:])
        let row = try JSONEncoder().encode(#require(model.row))
        func words(_ fields: [String: CloudJSONValue]) throws -> String? {
            let changed = try JSONDecoder().decode([String: CloudJSONValue].self, from: row).merging(fields) { $1 }
            return SessionStartFailure.words(try JSONDecoder().decode(CloudWorkspaceDocument.self, from: JSONEncoder().encode(changed)))
        }
        #expect(codes.count > 35)
        var all: Set<String> = []
        for code in codes {
            for rules in [[:], ["wakesOnUseUntil": .null]] as [[String: CloudJSONValue]] {
                for team in [[:], ["canExecute": true]] as [[String: CloudJSONValue]] {
                    let fields = rules.merging(team) { $1 }.merging(["errorCode": .string(code)]) { $1 }
                    let asleep = try #require(try words(fields.merging(["state": "stopped"]) { $1 }))
                    let failed = try words(fields.merging(["state": "failed", "recoverable": true]) { $1 })
                    #expect(asleep == failed, "\(code)")
                    #expect(asleep.range(of: "delete|new workspace|new one|unavailable", options: [.regularExpression, .caseInsensitive]) == nil, "\(code): \(asleep)")
                    #expect(asleep.range(of: rules.isEmpty ? "wake it" : "start it", options: .caseInsensitive) == nil, "\(code): \(asleep)")
                    #expect(!asleep.hasSuffix("to try again."), "\(code)")
                    all.insert(asleep)
                    #expect(try words(fields.merging(["state": "starting"]) { $1 }) == nil)
                }
            }
        }
        // Each of the known ones is a reason of its own, not only that it didn't start.
        #expect(all.count > 12)
        #expect(try words(["state": "stopped", "errorCode": "live_connection_unavailable"]) == nil)
        #expect(try words(["state": "stopped"]) == nil)
    }

    @Test func theReasonStandsAboveTheFieldWithTheButton() async throws {
        let model = try await open(["wakesOnUseUntil": .null, "errorCode": "worker_boot_timeout"])
        #expect(model.wakeStage == .failed && SessionWakeLine.isShown(model) && model.startFailure != nil)
        // Whoever can't help it reads why, without a button.
        try await change(model, ["state": "failed", "recoverable": false])
        #expect(model.wakeStage == .closed && SessionWakeLine.isShown(model) && model.startFailure != nil)
        try await change(model, ["readOnly": true])
        #expect(model.wakeStage == nil)
    }

    @Test func withAnOlderReasonUsingTheFieldStillWakesIt() async throws {
        let model = try await open(["wakesOnUseUntil": time(in: 600), "errorCode": "worker_boot_timeout"])
        #expect(model.wakeStage == .failed)
        model.useField()
        #expect(try await started(model))
    }

    @Test func aMessageThatWaitsSaysItItselfAndNothingElseDoes() async throws {
        let model = try await open(["wakesOnUseUntil": .null, "errorCode": "worker_boot_timeout"], sends: [.refused(ChatSendQueue.startFailed)])
        #expect(SessionWakeLine.isShown(model))
        try? await model.store.sender.send("Look at the total", options: SendOptions(agent: .claude))
        try await sessionWait { model.desk.queue?.isBad == true }
        #expect(model.desk.queue?.wait == .refused(ChatSendQueue.startFailed) && model.desk.queue?.action != nil)
        #expect(model.desk.why == model.startFailure && model.startFailure != nil)
        #expect(model.wakeStage == .failed && !SessionWakeLine.isShown(model))
    }

    @Test func theLongestReasonLeavesRoomAtTheLargestTextSize() async throws {
        let model = try await open(["wakesOnUseUntil": .null])
        func height() -> CGFloat {
            let line = SessionWakeLine(model: model).environment(\.dynamicTypeSize, .accessibility5)
            return UIHostingController(rootView: line).sizeThatFits(in: CGSize(width: 320, height: CGFloat.greatestFiniteMagnitude)).height
        }
        let button = height()
        let gapAboveButton: CGFloat = 8
        var longest = ""
        for code in codes {
            try await change(model, ["errorCode": .string(code), "canExecute": true])
            if let words = model.startFailure, words.count > longest.count { longest = words }
            #expect(height() - button - gapAboveButton <= 150, "\(code)")
        }
        #expect(longest.count > 100)
    }

    @Test func aFailedStartKeepsTheButton() async throws {
        let model = try await open(["wakesOnUseUntil": .null], start: ["refused": "workspace_unavailable"])
        #expect(await !model.wake(alerts: false))
        #expect(model.wakeStage == .failed && model.work.problem == nil)
        // Newer than what failed here: somebody else started it, and it sleeps again.
        try await change(model, ["updatedAt": "2036-01-01T00:00:00.000Z"])
        #expect(model.wakeStage == .asleep)
        try await change(model, ["state": "failed", "recoverable": true])
        #expect(model.wakeStage == .failed)
    }
}

private extension SessionSampleTransport {
    func change(_ fields: [String: CloudJSONValue]) { changes.merge(fields) { $1 } }
}
