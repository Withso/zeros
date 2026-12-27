import Foundation
import Testing
@testable import ZerosCore

/// `composer-commands.json` was written by the Mac's own code (builtin-commands.ts, cloud-native-ui.ts,
/// slash-command-filter.ts), without the two rows a phone also leaves out: Claude's add-dir and Cursor's compact.
struct SlashCommandsTests {
    private struct Vectors: Decodable {
        struct Row: Decodable { let name: String, description: String, kind: String, hint: String? }
        struct Case: Decodable {
            let agent: String, skills: CloudJSONValue, live: CloudJSONValue
            let rows: [Row], search: [String: [String]], kinds: [String: String]
        }
        let cases: [Case]
    }

    private func cases() throws -> [Vectors.Case] {
        let url = try #require(Bundle.module.url(forResource: "composer-commands", withExtension: "json",
                                                 subdirectory: "Fixtures"))
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url)).cases
    }

    @Test func theListIsTheMacsForEveryAgent() throws {
        for expected in try cases() {
            let skills = try WorkspaceSkill.list(.object(["skills": expected.skills]))
            let live = try #require(SlashCommand.live(.object(["sessionUpdate": .string("available_commands_update"),
                                                               "availableCommands": expected.live])))
            let rows = SlashCommands.list(agent: expected.agent, skills: skills, live: live)
            #expect(rows.map(\.name) == expected.rows.map(\.name), "\(expected.agent)")
            #expect(rows.map(\.description) == expected.rows.map(\.description), "\(expected.agent)")
            #expect(rows.map(\.kind.rawValue) == expected.rows.map(\.kind))
            #expect(rows.map(\.hint) == expected.rows.map(\.hint))
            #expect(Set(rows.map(\.id)).count == rows.count)
            for (query, names) in expected.search {
                #expect(SlashCommands.search(rows, query).map(\.name) == names, "\(expected.agent) \(query)")
            }
            // What the Mac runs itself, the phone does too; everything else goes to the agent as words.
            for row in rows where row.kind == .command {
                let choice = SlashCommands.choice(row, agent: expected.agent)
                let isAction = if case .action = choice { true } else { false }
                #expect(isAction == (expected.kinds[row.name] == "inline"), "\(expected.agent) \(row.name)")
            }
        }
    }

    @Test func aPhoneNeverListsWhatCloudCantDo() {
        let live = [SlashCommand(name: "login", description: ""), SlashCommand(name: "add-dir", description: ""),
                    SlashCommand(name: "cost", description: "")]
        let claude = SlashCommands.list(agent: "claude", live: live).map(\.name)
        #expect(claude.contains("cost"))
        #expect(Set(claude).isDisjoint(with: ["login", "add-dir", "memory", "agents"]))
        #expect(!SlashCommands.list(agent: "cursor").map(\.name).contains("compact"))
        #expect(!SlashCommands.list(agent: "codex").map(\.name).contains("goal"))
        #expect(SlashCommands.list(agent: "newer-agent").isEmpty)
        // A skill of such a name is the repository's own and works.
        let skill = WorkspaceSkill(id: "memory", name: "memory", description: "")
        #expect(SlashCommands.list(agent: "claude", skills: [skill]).contains { $0.id == "skill:memory" })
    }

    @Test func choosingARowInsertsItOrDoesItHere() {
        func choice(_ name: String, _ agent: String, _ kind: SlashCommand.Kind = .command) -> SlashChoice {
            SlashCommands.choice(SlashCommand(name: name, description: "", kind: kind), agent: agent)
        }
        #expect(choice("compact", "claude") == .action(.compact) && choice("clear", "claude") == .action(.newChat))
        #expect(choice("model", "codex") == .action(.chooseModel) && choice("mcp", "codex") == .action(.showTools))
        #expect(choice("plan", "claude") == .action(.plan) && choice("ultracode", "claude") == .action(.ultracode))
        #expect(choice("model", "claude") == .pill(ComposerPill(kind: .command, value: "model")))
        #expect(choice("plan", "cursor") == .pill(ComposerPill(kind: .command, value: "plan")))
        #expect(choice("compact", "claude", .skill) == .pill(ComposerPill(kind: .skill, value: "compact")))
        #expect(SlashChoice.Action.compact.waitsForSend && SlashChoice.Action.newChat.waitsForSend)
        #expect(!SlashChoice.Action.showTools.waitsForSend)
    }

    @Test func aMessageOfOneCommandRunsItInsteadOfBeingSent() {
        #expect(SlashCommands.action(sending: ComposerText(" /compact \n"), agent: "claude") == .compact)
        let pill = ComposerText("\(ComposerText.mark) ", pills: [ComposerPill(kind: .command, value: "clear")])
        #expect(SlashCommands.action(sending: pill, agent: "claude") == .newChat)
        #expect(SlashCommands.action(sending: ComposerText("/compact now"), agent: "claude") == nil)
        #expect(SlashCommands.action(sending: ComposerText("compact"), agent: "claude") == nil)
        #expect(SlashCommands.action(sending: ComposerText("/compact"), agent: "cursor") == nil)
        let skill = ComposerText("\(ComposerText.mark)", pills: [ComposerPill(kind: .skill, value: "compact")])
        #expect(SlashCommands.action(sending: skill, agent: "claude") == nil)
    }

    @Test func tabsPartTheListAndMarkedLettersAreTheRunFound() {
        let rows = SlashCommands.list(agent: "codex", skills: [WorkspaceSkill(id: "a", name: "a", description: "")])
        #expect(rows.filter(SlashCommands.Tab.all.shows) == rows)
        #expect(rows.filter(SlashCommands.Tab.skills.shows).map(\.name) == ["a", "visualize"])
        #expect(rows.filter(SlashCommands.Tab.commands.shows).map(\.name) == ["compact", "mcp", "model", "review"])
        #expect(SlashCommand(name: "pr-comments", description: "").matches("Com") == [3, 4, 5])
        #expect(SlashCommand(name: "pr-comments", description: "").matches("").isEmpty)
    }

    @Test func aBrokenAnswerIsAFailureAndABrokenSkillIsLeftOut() throws {
        #expect(throws: UnreadableList.self) { try WorkspaceSkill.list(.object([:])) }
        let answer = CloudJSONValue.object(["skills": .array([.object(["name": .string("no id")]),
                                                              .object(["id": .string("ok")])])])
        #expect(try WorkspaceSkill.list(answer) == [WorkspaceSkill(id: "ok", name: "ok", description: "")])
        #expect(SlashCommand.live(.object(["sessionUpdate": .string("usage_update")])) == nil)
    }
}
