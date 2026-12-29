import Foundation
import SwiftUI
import Testing
import ZerosCore
@testable import Zeros

/// The button above the message field that wakes a sleeping workspace, and when using the field still does.
@MainActor struct SessionWakeTests {
    @MainActor private final class Held { var app: AppDependencies? }
    private let held = Held()

    private func open(_ fields: [String: CloudJSONValue], start: CloudJSONValue? = nil) async throws -> SessionModel {
        var sample = try #require(SessionSample.chats("asleep"))
        sample.workspace.merge(fields) { $1 }
        if let start { sample.answers["start"] = start }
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
