import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// A chat that grows at its end and at its beginning, and rows in any order: nothing gets lost, nothing jumps.
struct SessionPageGrowthTests {
    private typealias Script = SessionRowsScript
    private typealias Stored = SessionRowsScript.Stored

    private static func make(_ rows: ArraySlice<SessionRow>, _ inputs: SessionPageInputs, _ memory: inout SessionPageMemory) -> SessionPage {
        SessionPage.make(Array(rows), inputs, startsHere: rows.startIndex == 0, memory: &memory) { [.text(AttributedString($1))] }
    }

    @Test func aGroupKeepsItsIdWhileItGrowsAndWhenItIsDone() {
        let steps: [Stored] = [.thought(), .read("a.swift"), .edit("a.swift"), .run("pnpm test")]
        for end in 1...steps.count {
            let live = Script.page([.you("go")] + steps.prefix(end), working: true)
            #expect(live.live?.work?.id == "m1")
            #expect(live.items.count == 1)
            let done = Script.page([.you("go")] + steps.prefix(end) + [.agent("Done.")])
            #expect(done.items[1].id == "work-m1")
        }
    }

    @Test func olderRowsComeInFrontWithoutNewIds() {
        let rows = Script.rows([.you("go"), .read("a"), .read("b"), .edit("a"), .edit("b"), .agent("In between."), .helper("A", status: "completed", call: "h1"),
                                .helper("B", status: "completed", call: "h2"), .helper("C", status: "completed", call: "h3"), .agent("Done.")])
        var memory = SessionPageMemory()
        let first = Self.make(rows[7...], .init(), &memory)
        #expect(first.items.map(\.id) == ["helpers-h2", "m9"])
        let second = Self.make(rows[3...], .init(), &memory)
        #expect(second.items.map(\.id) == ["work-m3", "m5", "helpers-h2", "m9"])
        let all = Self.make(rows[0...], .init(), &memory)
        #expect(all.items.map(\.id) == ["m0", "work-m3", "m5", "helpers-h2", "m9"])
        guard case .work(let work) = all.items[1] else { Issue.record("No group"); return }
        #expect(work.steps.map(\.id) == ["m1", "m2", "m3", "m4"])
        #expect(work.title == "Read 2 files, edited 2 files")
        #expect(second.startsHere == false)
        #expect(all.startsHere)
    }

    @Test func groupsPartAndJoinWithTheMessagesInBetween() {
        let rows = Script.rows([.you("go"), .read("a"), .agent("Now the edit."), .edit("a"), .agent("Done.")])
        var memory = SessionPageMemory()
        #expect(Self.make(rows[...], .init(showsNotes: true), &memory).items.map(\.id) == ["m0", "work-m1", "m2", "work-m3", "m4"])
        #expect(Self.make(rows[...], .init(showsNotes: false), &memory).items.map(\.id) == ["m0", "work-m1", "m4"])
        #expect(Self.make(rows[...], .init(showsNotes: true), &memory).items.map(\.id) == ["m0", "work-m1", "m2", "work-m3", "m4"])
    }

    @Test func loadingAnEarlierSwitchKeepsTheVisibleLinesIdentity() {
        let rows = Script.rows([.init(id: "mode", kind: "mode_switch", fields: ["to": "bypass"]),
                                .tool("Switched to Sonnet 5.6", "model_switch", id: "model")])
        var memory = SessionPageMemory()
        #expect(Self.make(rows[1...], .init(), &memory).items.map(\.id) == ["model"])
        let full = Self.make(rows[...], .init(), &memory)
        #expect(full.items.map(\.id) == ["model"])
        #expect(Self.rows(full.items, nil) == ["mode", "model"])
    }

    // MARK: Any order

    /// The same numbers in every run.
    private struct Dice {
        var state: UInt64
        mutating func roll(_ sides: Int) -> Int {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Int((state >> 33) % UInt64(sides))
        }
    }

    private static func row(_ index: Int, _ dice: inout Dice, _ helpers: inout [String]) -> Stored {
        let id = "r\(index)", statuses = ["completed", "completed", "completed", "failed", "in_progress"]
        let status = statuses[dice.roll(statuses.count)]
        var row: Stored
        switch dice.roll(14) {
        case 0: row = .you("message \(index)", id: id)
        case 1, 2: row = .agent("words \(index)", id: id)
        case 3: row = .thought(id: id)
        case 4, 5: row = .read("f\(dice.roll(4)).swift", status: status, id: id)
        case 6: row = .edit("f\(dice.roll(4)).swift", status: status, id: id)
        case 7, 8: row = .run("command \(index)", status: status, id: id)
        case 9: row = .search("x", status: status, id: id)
        case 10:
            row = .helper("Helper \(index)", status: status, call: id)
            helpers.append(id)
        case 11: row = .tool("Switched to Codex", "harness_switch", ["toAgentId": "codex", "harnessChanged": true], id: id)
        case 12: row = .init(id: id, kind: "hologram", fields: ["a": 1])
        default: row = .tool("Mystery", "other", status: status, id: id)
        }
        if row.fields["role"] != "user", !helpers.isEmpty, dice.roll(3) == 0 {
            let parent = helpers[dice.roll(helpers.count)]
            if parent != id { row = row.of(parent) }
        }
        return row
    }

    /// Every row a page shows, with the ids of what holds it.
    private static func rows(_ items: [SessionItem], _ live: SessionLive?) -> [String] {
        let atWork: [SessionItem] = live?.work.map { [.work($0)] } ?? []
        return (items + atWork).flatMap { item -> [String] in
            switch item {
            case .work(let work): work.steps.map(\.id)
            case .line(let line): line.sourceIDs ?? [line.id]
            case .helpers(let card): card.helpers.flatMap { [$0.id] + rows($0.items, $0.live) }
            default: item.id.hasSuffix("-report") ? [] : [item.id]
            }
        }
    }

    @Test(arguments: 0..<60) func noRowIsLostAndNoneIsThereTwice(seed: Int) {
        var dice = Dice(state: UInt64(seed) &* 7_919 &+ 13), helpers: [String] = []
        let stored = (0..<80).map { Self.row($0, &dice, &helpers) }
        let children = Set(stored.compactMap { $0.fields["parentToolId"] == nil ? nil : $0.id })
        var inputs = SessionPageInputs(working: dice.roll(2) == 0, showsNotes: dice.roll(2) == 0)
        if dice.roll(4) == 0 { inputs.delivered = "elsewhere" }
        let page = SessionPage.make(Script.rows(stored), inputs, startsHere: true) { [.text(AttributedString($1))] }

        let shown = Self.rows(page.items, page.live)
        #expect(shown.count == Set(shown).count)
        #expect(Set(shown) == Set(stored.compactMap(\.id)))
        let ids = page.items.map(\.id)
        #expect(ids.count == Set(ids).count)
        for item in page.items {
            #expect(!children.contains(item.id))
            if case .work(let work) = item { #expect(children.isDisjoint(with: work.steps.map(\.id))) }
        }
        #expect((page.live == nil) == !inputs.working)
        // Growing row by row, a thing that is in the chat keeps its id for good.
        var memory = SessionPageMemory(), before: [String] = []
        let all = Script.rows(stored)
        for end in stride(from: 5, through: all.count, by: 5) {
            let next = Self.make(all[..<end], .init(showsNotes: true), &memory).items.map(\.id)
            #expect(Array(next.prefix(before.count)) == before)
            before = next
        }
    }
}
