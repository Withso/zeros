import Foundation

/// One open chat. No disk state or transport ownership.
actor RemoteHistory {
    private let source: RemoteRequestPolicy
    /// Who works in the chat, as its computer lists it.
    private let agent: String?
    private let now: @Sendable () -> Duration
    private let sleep: @Sendable (Duration) async throws -> Void
    private var stored = RemoteStoredHistory()
    private var window = RemoteWindow()
    private var epoch = 0
    private var revision = 0
    private var lastSequence = -1
    private var nextChange: Duration?
    private var newestLimit = 200
    private var refreshing = false
    /// The latest place the computer told of that no read has reached.
    private var told: String?
    /// Something changed without a place of its own, so only a page has it.
    private var unplaced = false
    /// One reader at a time follows what is told. A new page replaces it.
    private var reader = 0
    private var following = false
    /// The window lacks something the computer sent, so nothing can follow it before a read.
    private var behind = false
    /// What came since then, in order. A read shows where it belongs.
    private var waiting = [RemoteWindow.Entry]()
    /// How often events were left out. A read that was asked for before doesn't know their place.
    private var omissions = 0
    /// The window begins inside a turn whose message hasn't been read.
    private var lacksOpening = false
    private var reads = 0
    /// The last read failed or couldn't tell where the waiting events belong. From then on one read follows at a time.
    private var nextAttempt: Duration?
    private var reading = false
    private var readers = [CheckedContinuation<Void, Never>]()
    private(set) var queued = [String]()
    private(set) var paused = false
    private(set) var runningTurn: String?

    init(_ source: RemoteRequestPolicy, agent: String? = nil,
         now: @escaping @Sendable () -> Duration = { .seconds(ProcessInfo.processInfo.systemUptime) },
         sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.source = source
        self.agent = agent
        self.now = now
        self.sleep = sleep
    }

    private var usesStoredHistory: Bool { source.capabilities.usesStoredHistory }

    func newest(limit: Int = 200) async throws -> TranscriptSnapshot {
        if usesStoredHistory {
            reader += 1
            following = false
            try await refreshStored(limit: limit)
            try await changed()
        } else {
            let seen = reads
            await begin()
            defer { end() }
            // What another reader got meanwhile serves this one too.
            if seen == reads || behind { try await catchUp(limit: limit, attempts: 3) }
            try await readOpening()
        }
        return try snapshot()
    }

    private func refreshStored(limit: Int) async throws {
        epoch += 1
        let started = epoch
        refreshing = true
        stored.endPaging()
        defer { if epoch == started { refreshing = false } }
        let owed = unplaced
        unplaced = false
        do {
            let value = try await read(.history, ["limit": .integer(Int64(limit))])
            try stored.read(value, older: false)
        } catch {
            unplaced = unplaced || owed
            throw error
        }
        newestLimit = limit
        revision += 1
    }

    func older(limit: Int = 200) async throws -> TranscriptSnapshot {
        if usesStoredHistory {
            guard !refreshing, let before = stored.before else { throw RemoteError.unavailable }
            try stored.beginPaging()
            let started = epoch
            defer { if started == epoch { stored.endPaging() } }
            let value = try await read(.history, ["limit": .integer(Int64(limit)), "beforeMsgId": .string(before)])
            guard before == stored.before else { throw RemoteError.stale }
            if try reset(value) { return try await newest(limit: newestLimit) }
            try stored.read(value, older: true)
            revision += 1
        } else {
            guard let before = window.before, let shown = window.shown.first?.seq else { throw RemoteError.unavailable }
            await begin()
            defer { end() }
            guard before == window.before else { return try snapshot() }
            // A turn is shown from its message on, so one page can be too little to show more.
            for page in 0..<Self.mostPages {
                guard let before = window.before, page == 0 || window.shown.first?.seq == shown else { break }
                let earlier = try await readPage(page == 0 ? limit : 200, before: before)
                window.insert(earlier.entries, hasOlder: earlier.hasOlder)
                revision += 1
            }
            try await catchUpOnTheRest()
        }
        return try snapshot()
    }

    private func read(_ operation: RemoteOperation, _ params: RemoteFields) async throws -> CloudJSONValue {
        var fields = params
        fields["chatId"] = .string(source.scope.chatID)
        let request = try RemoteRequest(operation: operation.rawValue, params: .object(fields))
        let started = epoch
        let value = try await source.request(request)
        guard epoch == started, value["chatId"] == .string(source.scope.chatID) else { throw RemoteError.stale }
        if usesStoredHistory { try value.fits(256 * 1024) }
        return value
    }

    private func reset(_ value: CloudJSONValue) throws -> Bool {
        guard value["reset"] == true else { return false }
        _ = try value.fields("chatId reset")
        stored = RemoteStoredHistory()
        return true
    }

    /// Takes an event when it comes and in that order. It never waits, because an answer is matched to what came before it.
    /// `true` when the event alone doesn't tell everything: then `follow()` reads the rest.
    func take(_ value: CloudJSONValue, from scope: RemoteScope, sequence: Int, at time: Int) throws -> Bool {
        try source.check()
        guard scope == source.scope, sequence > lastSequence, sequence <= remoteMaxInt, (0...remoteMaxInt).contains(time),
              value["workspaceId"] == .string(scope.workspaceID), value["chatId"] == .string(scope.chatID) else {
            throw RemoteError.stale
        }
        if try activity(value) {
            lastSequence = sequence
            // A change whose read failed is tried again with the next event.
            return usesStoredHistory
        }
        if usesStoredHistory {
            let event = try value.fields("kind workspaceId chatId cursor")
            guard event["kind"] == "history" else { throw RemoteError.invalid }
            told = try event.cursor("cursor")
            lastSequence = sequence
            return true
        }
        guard source.capabilities.offers("messages.window") else { throw RemoteError.unavailable }
        if value["kind"] == "deferred" {
            try checkDeferred(value)
            omit()
        } else {
            let event = try RemoteWindow.Entry(live: value, at: time)
            if !behind, window.append(event) {
                lastSequence = sequence
                revision += 1
                return false
            }
            behind = true
            waiting.append(event)
            // More than anyone needs to wait for. A read has them all.
            if waiting.count > 1_000 { omit() }
        }
        lastSequence = sequence
        return true
    }

    /// Reads until everything that came has its place. One at a time: who calls it meanwhile needn't wait.
    func follow() async throws {
        if usesStoredHistory { return try await changed() }
        guard !following else { return }
        following = true
        defer { following = false }
        while behind {
            if let time = nextAttempt, time > now() { try await sleep(time - now()) }
            await begin()
            defer { end() }
            guard behind else { return }
            try await catchUp(limit: nil, attempts: nextAttempt == nil ? 3 : 1)
            try await readOpening()
        }
    }

    private func checkDeferred(_ value: CloudJSONValue) throws {
        _ = try value.fields("kind workspaceId chatId turnId").id("turnId")
    }

    // Only running messages enter a transcript. Stored history supplies its own rows.
    private func activity(_ value: CloudJSONValue) throws -> Bool {
        switch value["kind"] {
        case "message":
            guard source.capabilities.authority else { throw RemoteError.unavailable }
            let fields = try value.fields("kind workspaceId chatId operationId turnId sender text state")
            let id = try fields.id("operationId")
            try fields.validateSender()
            guard fields["sender"]?["operationId"] == .string(id),
                  try fields.text("text", min: 0, max: 100_000).utf8.count <= 100_000 else { throw RemoteError.invalid }
            if fields["state"] == "running" {
                runningTurn = try fields.id("turnId")
                queued.removeAll { $0 == id }
                return usesStoredHistory
            }
            try fields.one("state", "queued dropped")
            guard fields["turnId"] == .null else { throw RemoteError.invalid }
            if fields["state"] == "dropped" { queued.removeAll { $0 == id } }
            else if !queued.contains(id) { queued.append(id) }
        case "queue":
            guard source.capabilities.authority else { throw RemoteError.unavailable }
            let fields = try value.fields("kind workspaceId chatId paused")
            guard let pause = fields["paused"] else { throw RemoteError.invalid }
            if pause != .null {
                let stopped = pause["reason"] == "stopped"
                let detail = try pause.fields(stopped ? "reason by" : "reason")
                try detail.one("reason", "stopped away")
                if stopped {
                    guard let by = detail["by"] else { throw RemoteError.invalid }
                    let actor = try by.fields("accountId controllerId name")
                    _ = try actor.id("controllerId")
                    if actor["accountId"] != .null { _ = try actor.id("accountId") }
                    if actor["name"] != .null { _ = try actor.text("name", max: 200) }
                }
            }
            paused = pause != .null
        case "done":
            let fields = try value.fields("kind workspaceId chatId turnId stopReason interruption")
            let turn = try fields.id("turnId")
            _ = try fields.text("stopReason", max: 64)
            if fields["interruption"] != nil { _ = try fields.text("interruption", max: 32) }
            if turn == runningTurn { runningTurn = nil }
            // A Mac keeps the reason apart from its stored changes, so it tells of none.
            if usesStoredHistory, fields["interruption"] != nil { unplaced = true }
            return usesStoredHistory
        // A Mac says itself when what it stored of a turn changed.
        case "text", "update", "refused":
            guard usesStoredHistory else { return false }
            let event = try RemoteWindow.Entry(live: value, at: 0)
            if event.kind == "text" { runningTurn = event.turn }
        case "deferred":
            guard usesStoredHistory else { return false }
            try checkDeferred(value)
        default: return false
        }
        return true
    }

    // MARK: Numbered history

    private static let mostPages = 60

    /// One read at a time. Whoever comes meanwhile waits and shares what it brings.
    private func begin() async {
        guard reading else { return reading = true }
        await withCheckedContinuation { readers.append($0) }
    }

    private func end() {
        if readers.isEmpty { reading = false } else { readers.removeFirst().resume() }
    }

    private func readPage(_ limit: Int, before: Int? = nil) async throws -> RemoteWindow.Page {
        var fields: RemoteFields = ["limit": .integer(Int64(limit))]
        fields["before"] = before.map { .integer(Int64($0)) }
        return try await RemoteWindow.Page(read(.window, fields), before: before, scope: source.scope)
    }

    private func omit() {
        behind = true
        waiting = []
        omissions += 1
    }

    /// Reads what is new and finds the place of the events that came meanwhile. It never guesses: what can't be told yet
    /// waits for the next small read.
    private func catchUp(limit: Int?, attempts: Int) async throws {
        defer { nextAttempt = behind ? now() + .seconds(1) : nil }
        for attempt in 0..<attempts {
            let asked = (live: window.live.count, waiting: waiting.count, omissions: omissions)
            // Room for what comes while the answer travels. A chat that hasn't been read begins with a whole page.
            let few = window.confirmed == 0 ? 200 : min(200, waiting.count * 2 + 6)
            let page = try await readPage(attempt == 0 ? limit ?? few : few)
            let answered = (live: window.live.count, waiting: waiting.count)
            let live = try await install(page)
            reads += 1
            revision += 1
            guard omissions == asked.omissions else { continue }
            if let live {
                // What was shown live doesn't follow what was read, so it has to find its place like the rest.
                guard !behind else { omit(); continue }
                behind = true
                waiting = live
                place(atLeast: asked.live, atMost: answered.live)
            } else if behind { place(atLeast: asked.waiting, atMost: answered.waiting) }
            guard behind else { return }
        }
    }

    /// Puts a page into the window. Returns what was shown live if that couldn't stay where it was.
    private func install(_ newest: RemoteWindow.Page) async throws -> [RemoteWindow.Entry]? {
        var page = newest, left = Self.mostPages - 1
        if window.confirmed > 0 { try await extend(&page, to: window.last, pages: &left) }
        var live = window.live, fit = try window.take(page)
        if fit == .apart, window.confirmed > 0 {
            try await extend(&page, to: window.confirmed, pages: &left)
            live = window.live
            fit = try window.take(page)
        }
        if fit == .whole { return nil }
        if fit == .apart {
            window = try RemoteWindow(page)
            lacksOpening = true
        }
        return live.isEmpty ? nil : live
    }

    /// Reads back until a page meets what is held. What lies too far back isn't worth it: the chat starts anew.
    private func extend(_ page: inout RemoteWindow.Page, to last: Int, pages left: inout Int) async throws {
        while page.hasOlder, let first = page.entries.first?.seq, first > last + 1, first - last - 1 <= left * 200 {
            let earlier = try await readPage(min(200, first - last - 1), before: first)
            left -= 1
            page.entries.insert(contentsOf: earlier.entries, at: 0)
            page.hasOlder = earlier.hasOlder
        }
    }

    private func place(atLeast least: Int, atMost most: Int) {
        let fits = window.recorded(waiting, atLeast: least, atMost: most)
        guard let count = fits.first else { return waiting = [] }
        // What was here before the read is in the history for sure. The rest waits for the next one.
        guard fits.count == 1 else { return waiting.removeFirst(least) }
        waiting.removeFirst(count)
        while let next = waiting.first, window.append(next) { waiting.removeFirst() }
        behind = !waiting.isEmpty
    }

    /// A turn is shown from the message that opened it, however long it is.
    private func readOpening() async throws {
        for _ in 1..<Self.mostPages {
            guard lacksOpening, !window.hasOpening, let before = window.before else { break }
            let earlier = try await readPage(200, before: before)
            window.insert(earlier.entries, hasOlder: earlier.hasOlder, isShown: false)
            revision += 1
        }
        lacksOpening = false
        try await catchUpOnTheRest()
    }

    /// Something can go missing while an earlier page travels.
    private func catchUpOnTheRest() async throws {
        if behind, nextAttempt == nil { try await catchUp(limit: nil, attempts: 3) }
    }

    // MARK: Stored history

    private func changed() async throws {
        guard !refreshing, !following else { return }
        following = true
        let own = reader
        defer { if reader == own { following = false } }
        while let cursor = stored.cursor, unplaced || (told ?? cursor) != cursor {
            let notice = told
            if let deadline = nextChange, deadline > now() {
                try await sleep(deadline - now())
                guard reader == own else { throw RemoteError.stale }
                continue
            }
            nextChange = now() + .seconds(1)
            do {
                if unplaced { try await refreshStored(limit: newestLimit) } else { try await changes() }
            } catch {
                // Only what was told meanwhile gets a read of its own.
                guard reader == own, told != notice else { throw error }
                continue
            }
            if told == notice { told = nil }
        }
    }

    private func changes() async throws {
        var visited = Set<String>()
        for _ in 0..<8 {
            guard let cursor = stored.cursor, visited.insert(cursor).inserted else { throw RemoteError.invalid }
            let value = try await read(.changes, ["since": .string(cursor)])
            if try reset(value) { break }
            let more = try stored.change(value)
            revision += 1
            if !more { return }
        }
        try await refreshStored(limit: newestLimit)
    }

    func snapshot() throws -> TranscriptSnapshot {
        try source.check()
        var availability = stored.availability
        let messages = try usesStoredHistory ? stored.messages
            : RemoteWindowRows(window, scope: source.scope, agent: agent).messages(availability: &availability)
        // Reserve one unloaded index while the beginning is unknown.
        let first = (usesStoredHistory ? stored.before != nil : window.before != nil) ? 1 : 0
        var rows = [Int: CloudIndexedMessage]()
        for (offset, row) in messages.enumerated() {
            let index = first + offset
            rows[index] = CloudIndexedMessage(index: index, msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
        }
        var snapshot = TranscriptSnapshot(revision: revision, messageCount: first + messages.count, rows: rows, historyState: nil,
                                  turnOpenings: stored.turnOpening.map { [first: $0] } ?? [:])
        snapshot.availability = availability
        return snapshot
    }
}
