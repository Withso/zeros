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

    private func menu(_ branch: String, project: String? = "example/project", effort: String = "medium",
                      pick: @escaping () -> Void = {}) -> NewSessionMenu {
        let choice = AgentChoice(agent: "claude", model: "opus", effort: effort, permissionMode: "")
        let models = ComposerAgentMenu(now: choice, agentName: "Claude", models: [.init(id: "opus", name: "Opus")],
                                       efforts: [.init(id: "medium", name: "Medium"), .init(id: "high", name: "High")])
        return NewSessionMenu(projects: projects, recent: [], project: project, branch: branch, models: models,
                              pickProject: pick, pickBranch: {}, choose: { _ in })
    }

    @Test func equalUpdatesKeepTheMenuAndUseTheLatestAction() async throws {
        let button = StayingMenuButton()
        let shown = menu("main").makeCoordinator()
        var picked = 0
        shown.update(menu("main", project: nil) { picked = 1 }, on: button)
        #expect(button.menu == nil)
        await shown.pending?.value
        let original = try #require(button.menu)
        shown.update(menu("main", project: nil) { picked = 2 }, on: button)
        #expect(shown.pending == nil)
        #expect(button.menu === original)
        let all = try #require(original.children.last as? UIAction)
        #expect(all.title == "All projects")
        button.sendAction(all)
        #expect(picked == 2)
        shown.update(menu("other", project: nil, effort: "high") { picked = 3 }, on: button)
        #expect(shown.pending == nil && button.menu === original)
        button.sendAction(all)
        #expect(picked == 3)
    }

    @Test func legacyProjectAndStartKeepTheirDirectDisclosures() async throws {
        let button = StayingMenuButton()
        let shown = menu("main").makeCoordinator()
        button.accessibilityLabel = "Before"
        shown.update(menu("main"), on: button)
        #expect(button.menu == nil && button.accessibilityLabel == "Before")
        await shown.pending?.value
        let original = try #require(button.menu)
        let project = try #require(original.children.first as? UIMenu)
        let start = try #require(original.children[1] as? UIMenu)
        #expect(project.title == "Project" && project.subtitle == "project")
        #expect(start.title == "Start from" && start.subtitle == "main")
        for row in [project, start] {
            #expect(row.children.count == 1)
            #expect(row.children.first is UIDeferredMenuElement)
        }
        shown.update(menu("main"), on: button)
        #expect(shown.pending == nil && button.menu === original)
        shown.update(menu("feature"), on: button)
        #expect(button.menu === original && button.accessibilityLabel?.contains("main") == true)
        await shown.pending?.value
        #expect(button.menu?.children[1].subtitle == "feature")
        #expect(button.accessibilityLabel?.contains("feature") == true)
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
