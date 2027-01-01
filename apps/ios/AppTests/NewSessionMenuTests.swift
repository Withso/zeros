import Foundation
import Testing
import UIKit
import ZerosCore
@testable import Zeros

@MainActor
struct NewSessionMenuTests {
    private let projects: NewSessionProjects

    init() async throws {
        let server = FixtureTransport()
        await server.scenario("legacy")
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.newWorkspace.projects.refresh(in: scope)
        projects = scope.newWorkspace.projects
    }

    private func menu(_ branch: String, effort: String = "medium", pick: @escaping () -> Void = {}) -> NewSessionMenu {
        let choice = AgentChoice(agent: "claude", model: "opus", effort: effort, permissionMode: "")
        let models = ComposerAgentMenu(now: choice, agentName: "Claude", models: [.init(id: "opus", name: "Opus")],
                                       efforts: [.init(id: "medium", name: "Medium"), .init(id: "high", name: "High")])
        return NewSessionMenu(projects: projects, recent: [], project: "example/project", branch: branch, models: models,
                              pickProject: pick, pickBranch: {}, choose: { _ in })
    }

    @Test func equalUpdatesKeepTheMenuAndUseTheLatestAction() async throws {
        let button = StayingMenuButton()
        let shown = menu("main").makeCoordinator()
        var picked = 0
        shown.update(menu("main") { picked = 1 }, on: button)
        #expect(button.menu == nil)
        await shown.pending?.value
        let original = try #require(button.menu)
        shown.update(menu("main") { picked = 2 }, on: button)
        #expect(shown.pending == nil)
        #expect(button.menu === original)
        let project = try #require(original.children.first as? UIAction)
        button.sendAction(project)
        #expect(picked == 2)
    }

    @Test func updatesCoalesceAndReturningToTheShownChoicesDoesNothing() async throws {
        let button = StayingMenuButton()
        let shown = menu("main").makeCoordinator()
        shown.update(menu("main"), on: button)
        await shown.pending?.value
        let original = try #require(button.menu)
        shown.update(menu("other"), on: button)
        shown.update(menu("main"), on: button)
        await shown.pending?.value
        #expect(button.menu === original)
        shown.update(menu("other"), on: button)
        shown.update(menu("latest", effort: "high"), on: button)
        #expect(button.menu === original)
        await shown.pending?.value
        let latest = try #require(button.menu)
        #expect(latest.children[1].subtitle == "latest")
        #expect(latest.children[2].subtitle == "Opus, High")
        #expect(shown.pending == nil)
    }
}
