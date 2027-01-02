import Foundation
import Testing
@testable import ZerosCore

private typealias F = HistoryFixture
private typealias Value = CloudJSONValue

/// Records each entry in the step that publishes it and pages its history, as a real computer does.
/// Time passes only while an answer travels or the test says so.
private actor Computer {
    private(set) var calls = [RemoteCall]()
    private(set) var clock = 0
    /// The most reads that were on their way at once.
    private(set) var most = 0
    private var reading = 0
    private var entries = [Value]()
    private var unrecorded = 0
    private var sequence = 0
    private let trip: Int
    private let perPage: Int
    private var history: RemoteHistory?
    /// What the agent writes, one piece every 100 ms.
    private var writing = [(turn: String, body: RemoteFields)]()
    private var nextPiece = 0
    private var during = [@Sendable (Computer) async throws -> Void]()
    private var travel = [@Sendable (Computer) async throws -> Void]()
    private(set) var failures = [String]()
    private var others = [Task<Void, Error>]()

    init(trip: Int = 0, perPage: Int = 200) {
        self.trip = trip
        self.perPage = perPage
    }

    /// Calls for a page from the message on, and not only for what is new.
    var wholePages: Int { calls.filter { $0.params["limit"] == 200 && $0.params["before"] == nil }.count }
    var uptime: Duration { .milliseconds(clock) }

    func open(agent: String? = nil) throws -> RemoteHistory {
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(["messages.window"]),
            accepted: ["operation-catalog", "authority"]), current: { true }) { try await self.answer($0) }
        let time = Ticks()
        ticks = time
        let history = RemoteHistory(source, agent: agent, now: { time.now }, sleep: { try await self.pass(Int($0 / .milliseconds(1))) })
        self.history = history
        return history
    }

    private var ticks: Ticks?

    // MARK: What happens there

    func record(_ body: RemoteFields, turn: String = F.turn) {
        var entry = body
        entry["seq"] = .integer(Int64(entries.count + 1))
        entry["turnId"] = .string(turn)
        entry["recordedAt"] = .integer(Int64(1_000 + entries.count))
        entries.append(.object(entry))
    }

    /// Its disk is full: the turn goes on, and the next entry that is written says how many are missing.
    func lose(_ body: RemoteFields, turn: String = F.turn) async throws {
        unrecorded += 1
        try await deliver(body, turn: turn)
    }

    func say(_ body: RemoteFields, turn: String = F.turn) async throws {
        if unrecorded > 0 {
            record(["kind": "gap", "missing": .integer(Int64(unrecorded))], turn: turn)
            unrecorded = 0
        }
        var kept = body
        if kept["kind"] == "message" {
            kept["kind"] = "user"
            kept["operationId"] = nil
            kept["state"] = nil
        }
        record(kept, turn: turn)
        try await deliver(body, turn: turn)
    }

    func deliver(_ body: RemoteFields, turn: String = F.turn) async throws {
        guard let history else { throw RemoteError.invalid }
        sequence += 1
        var event = body
        event["workspaceId"] = .string(F.workspace)
        event["chatId"] = .string(F.chat)
        event["turnId"] = .string(turn)
        guard try await history.take(.object(event), from: F.scope(), sequence: sequence, at: 5_000 + sequence) else { return }
        // An answer that is on its way doesn't wait for the phone.
        if reading > 0 { others.append(Task { try await history.follow() }) } else { try await history.follow() }
    }

    /// Until the phone has read all it wants.
    private func settle() async throws {
        while !others.isEmpty { try await others.removeFirst().value }
    }

    // MARK: Time

    func write(_ pieces: [RemoteFields], turn: String = F.turn) {
        writing = pieces.map { (turn, $0) }
        nextPiece = clock + 100
    }

    func pass(_ milliseconds: Int) async throws {
        let end = clock + milliseconds
        while !writing.isEmpty, nextPiece <= end {
            clock = max(clock, nextPiece)
            ticks?.now = uptime
            nextPiece += 100
            let piece = writing.removeFirst()
            do { try await say(piece.body, turn: piece.turn) } catch { failures.append("\(error)") }
        }
        clock = max(clock, end)
        ticks?.now = uptime
    }

    /// Until everything is written.
    func finish() async throws {
        try await settle()
        while !writing.isEmpty { try await pass(100) }
        try await settle()
    }

    // MARK: Its answers

    /// The next answers, each with what happens before its page is made.
    func meanwhile(_ steps: [@Sendable (Computer) async throws -> Void]) { during = steps }
    /// The same, but the page is already on its way.
    func whileItTravels(_ steps: [@Sendable (Computer) async throws -> Void]) { travel = steps }

    private func answer(_ call: RemoteCall) async throws -> RemoteReply {
        calls.append(call)
        reading += 1
        most = max(most, reading)
        defer { reading -= 1 }
        if !during.isEmpty { try await during.removeFirst()(self) }
        try await pass(trip / 2)
        let page = window(call)
        if !travel.isEmpty { try await travel.removeFirst()(self) }
        try await pass(trip - trip / 2)
        return RemoteReply(call, result: page)
    }

    private func window(_ call: RemoteCall) -> Value {
        func number(_ key: String) -> Int? {
            guard case .integer(let value) = call.params[key] else { return nil }
            return Int(value)
        }
        let end = min(entries.count, (number("before") ?? .max) - 1)
        let start = max(0, end - min(number("limit") ?? 200, perPage))
        var page: RemoteFields = ["chatId": .string(F.chat), "entries": .array(Array(entries[start..<end])), "hasOlder": .bool(start > 0)]
        if unrecorded > 0 { page["unrecorded"] = .integer(Int64(unrecorded)) }
        return .object(page)
    }
}

private final class Ticks: @unchecked Sendable {
    private let lock = NSLock()
    private var time: Duration = .zero
    var now: Duration {
        get { lock.withLock { time } }
        set { lock.withLock { time = newValue } }
    }
}

private func id(_ number: Int) -> String { "00000000-0000-4000-8000-" + String(repeating: "0", count: 12 - String(number).count) + String(number) }
private let second = id(5), third = id(6)
private func user(_ text: String) -> RemoteFields { ["kind": "user", "text": .string(text)] }
private func words(_ text: String, _ message: String? = nil, of helper: String? = nil) -> RemoteFields {
    var update: RemoteFields = ["sessionUpdate": "agent_message_chunk", "text": .string(text)]
    update["messageId"] = message.map(Value.string)
    update["parentToolId"] = helper.map(Value.string)
    return ["kind": "update", "update": .object(update)]
}
private func step(_ call: String, _ fields: RemoteFields = [:]) -> RemoteFields {
    let start: RemoteFields = ["sessionUpdate": "tool_call", "toolCallId": .string(call), "title": "Run", "kind": "execute", "status": "in_progress"]
    return ["kind": "update", "update": .object(start.merging(fields) { $1 })]
}
private func change(_ call: String, _ fields: RemoteFields = ["status": "completed"]) -> RemoteFields {
    let start: RemoteFields = ["sessionUpdate": "tool_call_update", "toolCallId": .string(call)]
    return ["kind": "update", "update": .object(start.merging(fields) { $1 })]
}
private func done(_ reason: String = "end_turn", _ interruption: String? = nil) -> RemoteFields {
    var fields: RemoteFields = ["kind": "done", "stopReason": .string(reason)]
    fields["interruption"] = interruption.map(Value.string)
    return fields
}
private let hidden: RemoteFields = ["kind": "deferred"]

private extension TranscriptSnapshot {
    var list: [Value] {
        rows.keys.sorted().map { (try? JSONDecoder().decode(Value.self, from: Data(rows[$0]!.payload.utf8))) ?? .null }
    }
    /// Each row in a word or two, from the top.
    var said: [String] {
        list.map { row in
            if row["remoteGap"] == true { return "gap" }
            if row["kind"] == "tool" { return "\(row["title"]?.string ?? "-"): \(row["status"]?.string ?? "-")" }
            return (row["role"] == "user" ? "> " : "") + (row["text"]?.string ?? "-")
        }
    }
    var ids: [String] { rows.keys.sorted().map { rows[$0]!.msgId } }
}

/// A chat while its agent writes.
struct RemoteWindowTests {
    @Test(arguments: [60, 120, 200, 1_000, 3_000, 5_000], [false, true])
    func aChatOpensAndGoesOnWhileTheAgentWrites(trip: Int, alike: Bool) async throws {
        let computer = Computer(trip: trip), pieces = (0..<160).map { alike ? "w" : "word\($0) " }
        let history = try await computer.open()
        await computer.record(user("go"))
        await computer.write(pieces.map { words($0) } + [done()])
        try await computer.pass(10)
        let first = try await history.newest()
        #expect(first.said.first == "> go")
        #expect(trip < 200 || first.said.count == 2)
        try await computer.finish()
        let last = try await history.snapshot()
        #expect(last.said == ["> go", pieces.joined()])
        #expect(last.list.first?["turnSummary"]?["status"] == "completed")
        #expect(await computer.failures.isEmpty)
        #expect(await computer.most == 1)
        #expect(await computer.wholePages == 1)
        // Words that are all alike can't say how many of them a page holds. Then a small read follows now and then.
        #expect(await computer.calls.count <= (alike ? 20 : 3))
    }

    @Test(arguments: [1, 3])
    func aWordDuringEachReadIsNeitherLostNorRepeated(count: Int) async throws {
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("go"))
        await computer.meanwhile((0..<9).map { read in
            { computer in for piece in 0..<count { try await computer.say(words("\(read).\(piece) ")) } }
        })
        let page = try await history.newest()
        let reads = await computer.calls.count
        #expect(reads <= 2)
        let text = (0..<reads).flatMap { read in (0..<count).map { "\(read).\($0) " } }.joined()
        #expect(page.said == ["> go", text])
        try await computer.say(words("next"))
        #expect(try await history.snapshot().said == ["> go", text + "next"])
        #expect(await computer.calls.count == reads)
    }

    @Test func aTurnWhoseMessageWasNotSeenIsReadOnce() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("one"), words("first"), done()] { await computer.record(body) }
        _ = try await history.newest()
        await computer.record(user("two"), turn: second)
        await computer.meanwhile((0..<9).map { read in { try await $0.say(words("\(read)"), turn: second) } })
        try await computer.say(words("a"), turn: second)
        let reads = await computer.calls.count
        #expect(reads <= 3)
        for piece in ["b", "c"] { try await computer.say(words(piece), turn: second) }
        let page = try await history.snapshot()
        #expect(page.said == ["> one", "first", "> two", reads == 2 ? "a0bc" : "a01bc"])
        #expect(await computer.calls.count == reads)
        #expect(await computer.wholePages == 1)
    }

    @Test func whatWasLeftOutWhileHiddenIsReadOnceAndKeepsItsPlace() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("go"), words("a")] { await computer.record(body) }
        _ = try await history.newest()
        await computer.record(words("b"))
        // More is left out while the first read travels, so what came after it has no place yet.
        await computer.meanwhile([{ computer in
            try await computer.say(words("c"))
            await computer.record(words("d"))
            try await computer.deliver(hidden)
            try await computer.say(words("e"))
        }])
        try await computer.deliver(hidden)
        #expect(try await history.snapshot().said == ["> go", "abcde"])
        try await computer.say(words("f"))
        #expect(try await history.snapshot().said == ["> go", "abcdef"])
        #expect(await computer.calls.count <= 3)
        #expect(await computer.wholePages == 1)
    }

    /// The word that waits is the same as one the page ends with, but it isn't that one.
    @Test func whatIsLeftOutDuringAReadMakesItsPlaceUnknown() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("one"), done()] { await computer.record(body) }
        _ = try await history.newest()
        await computer.record(user("two"), turn: second)
        await computer.whileItTravels([{ computer in
            await computer.record(words("b"), turn: second)
            try await computer.deliver(hidden, turn: second)
            try await computer.say(words("a"), turn: second)
        }])
        try await computer.say(words("a"), turn: second)
        #expect(try await history.snapshot().said == ["> one", "> two", "aba"])
    }

    /// What came while the connection was away has no event. The first read brings it, and a word comes meanwhile.
    @Test func aWordAfterUnseenOnesStaysBehindThem() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("go"), words("a")] { await computer.record(body) }
        _ = try await history.newest()
        await computer.record(words("b"))
        await computer.whileItTravels([{ try await $0.say(words("c")) }])
        #expect(try await history.newest().said == ["> go", "abc"])
        try await computer.say(words("d"))
        #expect(try await history.newest().said == ["> go", "abcd"])
    }

    @Test func twoReadersShareOneRead() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("go"), words("a")] { await computer.record(body) }
        let other = Later<TranscriptSnapshot>()
        await computer.meanwhile([{ _ in
            other.task = Task { try await history.newest() }
            for _ in 0..<50 { await Task.yield() }
        }])
        let first = try await history.newest(), same = try await other.value()
        #expect(first.said == ["> go", "a"] && same == first)
        #expect(await computer.calls.count == 1)
        // A read that failed is no answer for the next one.
        await computer.meanwhile([{ _ in throw RemoteError.unavailable }])
        await #expect(throws: RemoteError.self) { _ = try await history.newest() }
        #expect(try await history.newest().said == ["> go", "a"])
        #expect(await computer.calls.count == 3)
        #expect(await computer.most == 1)
    }

    @Test func moreWaitsThanAnyoneCanHold() async throws {
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("go"))
        await computer.meanwhile([{ computer in
            for piece in 0..<2_500 { try await computer.say(words(piece % 2 == 0 ? "x" : "y")) }
        }])
        _ = try await history.newest()
        try await computer.say(words("z"))
        let text = try await history.snapshot().said.last ?? ""
        #expect(text.count == 2_501 && text.hasSuffix("xyz"))
        #expect(await computer.failures.isEmpty)
    }
}

private final class Later<T: Sendable>: @unchecked Sendable {
    var task: Task<T, Error>?
    func value() async throws -> T { try await #require(task).value }
}

/// Turns and gaps that are longer than a page.
extension RemoteWindowTests {
    @Test func aLongTurnBeginsWithItsMessageAndHasAnEnd() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("before")] + (0..<298).map({ _ in words("x") }) + [done()] { await computer.record(body) }
        await computer.record(user("go"), turn: second)
        for piece in 0..<450 { await computer.record(words("\(piece) ", "m\(piece / 100)"), turn: second) }
        await computer.record(step("a"), turn: second)
        let page = try await history.newest()
        #expect(page.said.first == "> go" && page.said.last == "Run: in_progress")
        #expect(page.list.dropFirst().allSatisfy { $0["turnId"] == page.list[0]["id"] })
        #expect(await computer.calls.count == 3)
        try await computer.say(done("cancelled"), turn: second)
        let ended = try await history.snapshot()
        #expect(ended.list.first?["turnSummary"]?["status"] == "cancelled")
        #expect(ended.said.last == "Run: failed")
        #expect(ended.ids == page.ids)
        let whole = try await history.older()
        #expect(whole.said[0] == "> before" && whole.said[2] == "> go")
        #expect(whole.ids.dropFirst(2) == ended.ids[...])
        #expect(await computer.calls.count == 4)
    }

    @Test func anOlderPageGoesBackToTheMessageToo() async throws {
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("long"))
        for piece in 0..<300 { await computer.record(step("s\(piece)", ["status": "completed"])) }
        await computer.record(done())
        await computer.record(user("short"), turn: second)
        #expect(try await history.newest().said == ["> short"])
        let page = try await history.older(limit: 50)
        #expect(page.said.count == 302 && page.said.first == "> long")
        #expect(page.list.first?["turnSummary"]?["status"] == "completed")
    }

    @Test func aTurnThatIsLongerThanAnyoneReadsShowsItsNewestPart() async throws {
        let computer = Computer(perPage: 5), history = try await computer.open()
        await computer.record(user("go"))
        for piece in 0..<400 { await computer.record(words("\(piece) ")) }
        let page = try await history.newest()
        #expect(page.said.last?.hasSuffix("398 399 ") == true)
        #expect(await computer.calls.count == 60)
        _ = try await history.newest()
        #expect(await computer.calls.count == 61)
        for _ in 0..<21 { #expect(try await history.older().ids.last == page.ids.last) }
        #expect(try await history.snapshot().said == ["> go", (0..<400).map { "\($0) " }.joined()])
        try await computer.say(words("end"))
        let after = try await history.snapshot()
        #expect(after.said.last?.hasSuffix("399 end") == true && after.ids.last == page.ids.last)
    }

    @Test(arguments: [false, true])
    func aChatThatGrewByMoreThanSixtyPagesOpensAgain(seen: Bool) async throws {
        let computer = Computer(perPage: 20), history = try await computer.open()
        await computer.record(user("old"))
        _ = try await history.newest(limit: 20)
        for piece in 0..<1_300 {
            if seen { try await computer.say(words("x")) } else { await computer.record(words("x")) }
        }
        let next: [(RemoteFields, String)] = [(done(), F.turn), (user("new"), second), (words("answer"), second)]
        for (body, turn) in next {
            if seen { try await computer.say(body["kind"] == "user" ? started("new") : body, turn: turn) }
            else { await computer.record(body, turn: turn) }
        }
        for _ in 0..<2 {
            let page = try await history.newest(limit: 20)
            #expect(page.said.suffix(2) == ["> new", "answer"])
            if seen { #expect(page.said == ["> old", String(repeating: "x", count: 1_300), "> new", "answer"]) }
        }
        try await computer.say(words(" goes on"), turn: second)
        #expect(try await history.snapshot().said.last == "answer goes on")
        #expect(await computer.calls.count <= 62)
    }

    private func started(_ text: String) -> RemoteFields {
        ["kind": "message", "text": .string(text), "operationId": .string(id(9)), "state": "running",
         "sender": ["accountId": .null, "controllerId": .string(F.host), "operationId": .string(id(9)), "name": .null]]
    }

    @Test(arguments: [false, true])
    func aNewPartIsReadOnlyAsFarAsItReaches(seen: Bool) async throws {
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("go"))
        if seen { _ = try await history.newest() }
        for _ in 0..<150 { if seen { try await computer.say(words("a")) } else { await computer.record(words("a")) } }
        if !seen { _ = try await history.newest() }
        for _ in 0..<12 { await computer.record(words("b")) }
        try await computer.deliver(hidden)
        #expect(try await history.snapshot().said.last == String(repeating: "a", count: 150) + String(repeating: "b", count: 12))
        let asked = await computer.calls.dropFirst().compactMap { $0.params["limit"] }
        #expect(asked == [6, 6])
    }
}

/// What a turn's entries become on the page.
extension RemoteWindowTests {
    private func page(_ entries: [RemoteFields], live: [RemoteFields] = []) async throws -> TranscriptSnapshot {
        let computer = Computer(), history = try await computer.open()
        for entry in entries { await computer.record(entry) }
        _ = try await history.newest()
        for entry in live { try await computer.say(entry) }
        let seen = try await history.snapshot(), again = try await Self.reopened(computer)
        // What arrived piece by piece reads like the page that is opened later.
        #expect(seen.said == again.said && seen.ids == again.ids)
        return seen
    }

    private static func reopened(_ computer: Computer) async throws -> TranscriptSnapshot { try await computer.open().newest() }

    @Test func aMessageIsOneTextWhateverHappensInBetween() async throws {
        let tail = [words("Hel", "m1"), change("a"), words("lo", "m1"), words("New", "m2")]
        for rows in [try await page([user("go"), step("a")] + tail), try await page([user("go"), step("a")], live: tail)] {
            #expect(rows.said == ["> go", "Run: completed", "Hello", "New"])
        }
        // Without an id only what follows directly belongs to it.
        let plain = try await page([user("go"), words("Hel"), step("a"), words("lo"), words("!"), words("", "m9")])
        #expect(plain.said == ["> go", "Hel", "Run: in_progress", "lo!"])
    }

    @Test func twoHelpersWriteAtOnce() async throws {
        let rows = try await page([user("go"), step("a"), step("b")], live: [
            words("Loo", "m", of: "a"), words("Che", "m", of: "b"), words("king", "m", of: "a"), words("cking", "m", of: "b")
        ])
        #expect(rows.said.suffix(2) == ["Looking", "Checking"])
        #expect(rows.list.suffix(2).map { $0["parentToolId"] } == ["a", "b"])
    }

    @Test func aStepInTheBackgroundEndsWhereItBegan() async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("go"), step("server", ["kind": "background_task", "title": "Server"]), done()] { await computer.record(body) }
        for body in [user("next"), words("ok")] { await computer.record(body, turn: second) }
        let before = try await history.newest()
        #expect(before.said == ["> go", "Server: in_progress", "> next", "ok"])
        try await computer.say(change("server", ["status": "completed", "content": [["type": "text", "text": "Stopped by itself"]]]), turn: second)
        let after = try await history.snapshot()
        #expect(after.said == ["> go", "Server: completed", "> next", "ok"])
        #expect(after.list[1]["turnId"] == after.list[0]["id"])
        // It begins anew: what the last run left behind isn't its own.
        try await computer.say(change("server", ["status": "in_progress"]), turn: second)
        let again = try await history.snapshot()
        #expect(again.said[1] == "Server: in_progress")
        #expect(again.list[1]["content"] == nil && again.list[1]["settledAt"] == nil)
        // Nobody has seen this one begin.
        try await computer.say(change("unknown"), turn: second)
        #expect(try await history.snapshot().said == again.said)
    }

    @Test(arguments: [("docs:notes.md", true), ("C:notes.md", false), ("c:/notes.md", false), ("/notes.md", false), ("a/../notes.md", false)])
    func aColonInAFileNameIsNoReasonToRefuseTheChat(path: String, right: Bool) async throws {
        let body = step("a", ["kind": "read", "title": "Read", "locations": [["path": .string(path)]]])
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("go"))
        _ = try await history.newest()
        if right {
            try await computer.say(body)
            #expect(try await history.snapshot().said == ["> go", "Read: in_progress"])
            #expect(try await Self.reopened(computer).said == ["> go", "Read: in_progress"])
        } else {
            await #expect(throws: RemoteError.invalid) { try await computer.say(body) }
            #expect(try await history.snapshot().said == ["> go"])
            await #expect(throws: RemoteError.invalid) { _ = try await Self.reopened(computer) }
        }
    }

    @Test func theFileOfAReadAndAPlanStandWhereTheChatLooksForThem() async throws {
        func read(_ call: String, _ paths: [String]) -> RemoteFields {
            step(call, ["kind": "read", "title": "Read", "status": "completed", "locations": .array(paths.map { ["path": .string($0)] })])
        }
        func plan(_ status: String, _ text: String) -> RemoteFields {
            change("p", ["title": "ExitPlanMode", "kind": "switch_mode", "status": .string(status), "content": [["type": "text", "text": .string(text)]]])
        }
        let rows = try await page([user("go"), read("a", ["src/a.ts"]), read("b", ["a.ts", "b.ts"]),
                                   step("p", ["title": "ExitPlanMode", "kind": "switch_mode", "status": "pending"]), plan("pending", "# Plan")],
                                  live: [plan("completed", "Approved.")]).list
        #expect(rows[1]["rawInput"] == ["file_path": "src/a.ts"] && rows[1]["locations"] == [["path": "src/a.ts"]])
        #expect(rows[2]["rawInput"] == nil)
        #expect(rows[3]["rawInput"] == ["plan": "# Plan"] && rows[3]["status"] == "completed")
    }

    @Test func aComputersOwnWordsAreNotItsAgents() async throws {
        let rows = try await page([user("go"), words("Answer", "m")], live: [
            words("Nothing came for an hour.", "host-notice:" + F.turn), words("Other", "host-notice:" + second), done("failed")
        ])
        #expect(rows.said == ["> go", "Answer", "Nothing came for an hour.", "Other"])
        #expect(rows.list.map { $0["role"] } == ["user", "agent", "system", "agent"])
    }

    @Test(arguments: [("end_turn", "completed", "in_progress"), ("cancelled", "cancelled", "failed"), ("interrupted", "failed", "failed"), ("failed", "failed", "failed")])
    func anEndReachesTheMessageAndTheOpenSteps(reason: String, status: String, open: String) async throws {
        let rows = try await page([user("go"), step("a"), change("a"), step("b")], live: [done(reason)])
        #expect(rows.list[0]["turnSummary"]?["status"]?.string == status)
        #expect(rows.said == ["> go", "Run: completed", "Run: \(open)"])
    }

    /// Claude reports a Stop as an interruption, and a command that was stopped didn't fail.
    @Test(arguments: [("claude", "interrupted"), ("claude", "cancelled"), ("claude", "failed"), ("codex", "interrupted")])
    func aStopReadsTheSameForClaude(agent: String, reason: String) async throws {
        let computer = Computer(), history = try await computer.open(agent: agent)
        for body in [user("go"), step("a"), step("b", ["kind": "other", "title": "Look"]), done(reason)] { await computer.record(body) }
        let rows = try await history.newest(), isStopped = agent == "claude" && reason != "failed"
        #expect(rows.list[0]["turnSummary"]?["status"] == (isStopped ? "cancelled" : "failed"))
        #expect(rows.said == ["> go", "Run: \(isStopped ? "completed" : "failed")", "Look: failed"])
    }

    @Test(arguments: ["restart", "recovered", "something new"])
    func anInterruptionSaysItOnce(reason: String) async throws {
        let gap: RemoteFields = ["kind": "gap", "missing": 1]
        let rows = try await page([user("go"), words("Part"), gap, done("interrupted", reason)])
        #expect(rows.said == ["> go", "Part"])
        #expect(rows.list[0]["turnSummary"]?["status"] == "failed")
        #expect(try await page([user("go"), words("Part"), gap, done("interrupted")]).said == ["> go", "Part", "gap"])
    }
}

/// Words that were shown, and that the computer could not write down.
extension RemoteWindowTests {
    @Test(arguments: [false, true])
    func wordsOnScreenStayWhenTheHistoryLacksThem(readBetween: Bool) async throws {
        let computer = Computer(), history = try await computer.open()
        for body in [user("go"), words("start ")] { await computer.record(body) }
        _ = try await history.newest()
        try await computer.lose(words("A "))
        try await computer.lose(words("B "))
        if readBetween { #expect(try await history.newest().said == ["> go", "start A B "]) }
        for piece in ["C ", "D "] { try await computer.say(words(piece)) }
        let live = try await history.snapshot()
        #expect(live.said == ["> go", "start A B C D "])
        #expect(try await history.newest().said == live.said)
        // From here on both count alike again: nothing that follows is lost or said twice.
        await computer.record(words("E "))
        try await computer.deliver(hidden)
        try await computer.say(step("a"))
        let next = try await history.newest()
        #expect(next.said == ["> go", "start A B C D E ", "Run: in_progress"])
        #expect(Set(next.ids).count == next.ids.count)
        #expect(try await Self.reopened(computer).said == ["> go", "start ", "gap", "C D E ", "Run: in_progress"])
    }

    /// A step that only this phone has seen has this phone's time, which can be ahead of the computer's.
    @Test func timesNeverGoBack() async throws {
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("go"))
        _ = try await history.newest()
        try await computer.lose(step("a"))
        for body in [step("b"), done()] { try await computer.say(body) }
        let page = try await history.newest(), times = page.rows.keys.sorted().map { page.rows[$0]!.createdAt }
        #expect(page.said == ["> go", "Run: in_progress", "Run: in_progress"] && times == times.sorted())
        #expect(page.list[0]["turnSummary"]?["endedAt"] == .integer(Int64(times[2])))
    }

    @Test func wordsNobodySawAreMissingFromTheStart() async throws {
        let computer = Computer(), history = try await computer.open()
        await computer.record(user("go"))
        _ = try await history.newest()
        try await computer.lose(words("A "))
        let fresh = try await computer.open()
        #expect(try await fresh.newest().said == ["> go", "gap"])
        try await computer.say(words("B "))
        #expect(try await fresh.snapshot().said == ["> go", "gap", "B "])
        #expect(try await fresh.newest().said == ["> go", "gap", "B "])
        #expect(try await history.snapshot().said == ["> go", "A "])
        #expect(await computer.calls.count == 3)
    }
}
