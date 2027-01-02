import Foundation

final class RelayBudget {
    private var remaining = 64 * 1024 * 1024

    fileprivate func reserve(_ size: Int) -> Bool {
        guard remaining >= size else { return false }
        remaining -= size
        return true
    }

    fileprivate func release(_ size: Int) { remaining += size }
}

final class RelayStream: RelayPrivate {
    enum End { case closed, interrupted }

    private final class Channel: RelayPrivate {
        let lane: RelayLane
        var send: Int
        var receive: Int
        var pending = 0
        var sent: UInt32 = 0
        var received: UInt32 = 0
        var frame: Data?
        var index = 0

        init(_ lane: RelayLane) {
            self.lane = lane
            send = lane.window
            receive = lane.window
        }

        func grant() -> Int {
            receive += pending
            defer { pending = 0 }
            return pending
        }

        func nextData() throws -> RelayRecord? {
            guard let frame else { return nil }
            let start = index * lane.body
            let bytes = Data(frame.dropFirst(start).prefix(lane.body))
            let cost = try lane.cost(bytes.count)
            guard send >= cost else { return nil }
            send -= cost
            let count = (frame.count + lane.body - 1) / lane.body
            let record = RelayRecord(kind: .data, lane: lane, grant: grant(), sequence: sent,
                                     index: index, count: count, total: frame.count, bytes: bytes)
            index += 1
            if index == count {
                self.frame = nil
                index = 0
                sent += 1
            }
            return record
        }
    }

    private let id: RelayID
    private let session: RelaySession
    private let budget: RelayBudget
    private let bulk = Channel(.bulk), control = Channel(.control)
    private var incoming: [RelayRecord] = []
    private var partial = Data()
    private var reserved = 0
    private var admitted = false
    private var end = End.interrupted

    init(id: RelayID, session: RelaySession, budget: RelayBudget = RelayBudget()) {
        self.id = id
        self.session = session
        self.budget = budget
    }

    deinit { abort() }

    var active: Bool { session.active }

    private func checked<T>(_ body: () throws -> T) throws -> T {
        do {
            try requireRelay(active)
            return try body()
        } catch {
            abort()
            throw RelayError.invalid
        }
    }

    func admit() throws {
        try checked {
            try requireRelay(!admitted)
            admitted = true
        }
    }

    private func allowed(_ lane: RelayLane, _ size: Int, sending: Bool) -> Bool {
        if !admitted && lane == .bulk { return false }
        if !admitted && sending { return size <= 1028 }
        return size <= (lane == .bulk ? 16_777_220 : lane.body)
    }

    func queue(_ lane: RelayLane, _ frame: Data) throws {
        try checked {
            let channel = lane == .control ? control : bulk
            try requireRelay(channel.frame == nil && allowed(lane, frame.count, sending: true))
            try checkRelayFrame(frame)
            channel.frame = frame
        }
    }

    func next(closing: Bool = false) throws -> Data? {
        try checked {
            if closing {
                if control.send >= 296 {
                    defer { abort() }
                    return try RelayRecord(kind: .close, lane: .control, grant: 0).seal(session, id: id)
                }
            } else if let record = try control.nextData() {
                return try record.seal(session, id: id)
            }
            for channel in [control, bulk] where channel.pending >= channel.lane.window / 4 {
                let credit = RelayRecord(kind: .credit, lane: channel.lane, grant: channel.grant())
                return try credit.seal(session, id: id)
            }
            return try closing ? nil : bulk.nextData()?.seal(session, id: id)
        }
    }

    func receive(_ packet: Data) throws -> Data? {
        try checked {
            let record = try RelayRecord.open(packet, session: session, id: id)
            let channel = record.lane == .control ? control : bulk
            channel.send += record.grant
            try requireRelay(channel.send <= record.lane.window)
            if record.kind == .credit { return nil }
            channel.receive -= packet.count
            try requireRelay(channel.receive >= 0)
            if record.kind == .close {
                if incoming.isEmpty && reserved == 0 { end = .closed }
                abort()
                return nil
            }
            try requireRelay(allowed(record.lane, record.total, sending: false))
            if record.lane == .bulk {
                incoming.append(record)
                return nil
            }
            try requireRelay(record.sequence == control.received && record.count == 1)
            control.received += 1
            control.pending += packet.count
            return record.bytes
        }
    }

    func takeBulk() throws -> Data? {
        try checked {
            while let record = incoming.first {
                try requireRelay(record.sequence == bulk.received && record.index * RelayLane.bulk.body == partial.count)
                if reserved == 0 {
                    guard budget.reserve(record.total) else { return nil }
                    reserved = record.total
                    partial.reserveCapacity(reserved)
                }
                try requireRelay(record.total == reserved)
                partial += record.bytes
                incoming.removeFirst()
                bulk.pending += try RelayLane.bulk.cost(record.bytes.count)
                if partial.count == reserved {
                    bulk.received += 1
                    defer { release() }
                    return partial
                }
            }
            return nil
        }
    }

    private func release() {
        budget.release(reserved)
        reserved = 0
        partial = Data()
    }

    func abort() {
        session.close()
        release()
        incoming.removeAll()
        bulk.frame = nil
        control.frame = nil
    }

    func endOfInput() -> End {
        abort()
        return end
    }
}
