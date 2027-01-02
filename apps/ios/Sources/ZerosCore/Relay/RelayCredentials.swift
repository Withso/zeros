import Foundation

struct RelayCertificate: RelayPrivate {
    let context: RelayContext
    let hostKey: Data
    let relayKey: Data
    let notBefore: Int64
    let notAfter: Int64
    fileprivate let signature: Data
    let encoded: Data

    func valid(_ now: Int64) -> Bool { notBefore <= now && now < notAfter }
}

final class RelayKeyRotation: RelayPrivate {
    private let environment: RelayEnvironment
    private let room: Data
    private let hostKey: Data
    private var current: RelayCertificate?

    init(environment: RelayEnvironment, room: Data, hostKey: Data, previous: Data? = nil) throws {
        try requireRelay(room.count == 16 && hostKey.count == 32 && hostKey.contains { $0 != 0 })
        self.environment = environment
        self.room = room
        self.hostKey = hostKey
        // An expired certificate still pins the generation after a long absence.
        if let previous { current = try verified(previous) }
    }

    func accept(_ data: Data, now: Int64) throws -> RelayCertificate {
        let cert = try verified(data)
        try requireRelay(cert.valid(now))
        if let current {
            let last = current.context.generation
            let generation = cert.context.generation
            try requireRelay(generation > last || (generation == last && cert.signature == current.signature))
        }
        current = cert
        return cert
    }

    private func verified(_ data: Data) throws -> RelayCertificate {
        let object = try RelayObject(data, limit: 2048)
        try object.check(["environment", "roomId", "generation", "relayKey", "notBefore", "notAfter", "signature"])
        guard let generation = try UInt32(exactly: object.number("generation")),
              try object.text("environment") == environment.rawValue, try object.bytes("roomId", 16) == room else {
            throw RelayError.invalid
        }
        let context = try RelayContext(environment: environment, room: room, generation: generation)
        let cert = try RelayCertificate(context: context, hostKey: hostKey, relayKey: object.bytes("relayKey", 32),
                                        notBefore: object.number("notBefore"), notAfter: object.number("notAfter"),
                                        signature: object.bytes("signature", 64), encoded: data)
        try requireRelay(cert.notBefore < cert.notAfter && cert.notAfter - cert.notBefore <= 120 * 86_400_000)
        try object.verify("relay-key-certificate", host: hostKey, body: object.fields.filter { $0.key != "signature" })
        return cert
    }
}

struct RelayPass: RelayPrivate {
    enum Scope: String { case session, reentry, recovery }

    let room: Data
    let scope: Scope
    let id: Data
    let epoch: Int64
    let expires: Int64
    let encoded: Data

    init(_ data: Data, room: Data, scope: Scope, now: Int64) throws {
        try self.init(RelayObject(data, limit: 2048), room: room, scope: scope, now: now)
    }

    init(_ object: RelayObject, room: Data, scope: Scope, now: Int64) throws {
        try object.check(["roomId", "passId", "scope", "exp", "epoch", "signature"])
        try requireRelay(object.bytes("roomId", 16) == room && object.text("scope") == scope.rawValue)
        self.room = room
        self.scope = scope
        id = try object.bytes("passId", 16)
        epoch = try object.number("epoch")
        expires = try object.number("exp")
        try requireRelay(now >= 0 && now < expires && epoch > 0)
        // The room checks this signature. The host signs the entire pair in its welcome.
        _ = try object.bytes("signature", 64)
        encoded = try relayJSON(object.fields)
    }
}
