import Foundation

enum RelayAccessEnd: String, Error {
    case revoked, expired, changed = "grant-changed"

    static func verify(_ envelope: RelayObject, host: Data, transcript: Data) throws -> Self {
        try envelope.check(["body", "signature"])
        let body = try RelayObject(field: envelope.fields["body"])
        try body.check(["type", "reason"])
        guard try body.text("type") == "access-ended",
              let reason = try Self(rawValue: body.text("reason")) else { throw RelayError.invalid }
        try envelope.verify("host-access-ended", host: host, body: body.fields, transcript: transcript)
        return reason
    }
}

final class RelayConnection: RelayPrivate {
    private let stream: RelayStream
    private let signer: DeviceSigner
    private let host: Data
    private let transcript: Data
    private let expired: () -> Bool

    init(stream: RelayStream, signer: DeviceSigner, host: Data, transcript: Data,
         grant: RelayGrant, clock: RelayClock) {
        self.stream = stream
        self.signer = signer
        self.host = host
        self.transcript = transcript
        if let expiry = grant.expires {
            let deadline = clock.deadline(after: expiry - clock.wall())
            expired = { clock.wall() >= expiry || deadline() }
        } else {
            expired = { false }
        }
    }

    var active: Bool {
        if expired() { stream.abort() }
        return stream.active
    }

    private func authorize() async throws {
        guard active, await signer.current(), active, !Task.isCancelled else {
            stream.abort()
            throw RelayError.invalid
        }
    }

    func queue(_ lane: RelayLane, _ frame: Data) async throws {
        try await authorize()
        try stream.queue(lane, frame)
    }

    func next(closing: Bool = false) async throws -> Data? {
        try await authorize()
        return try stream.next(closing: closing)
    }

    func receive(_ packet: Data) async throws -> Data? {
        try await authorize()
        return try deliver(stream.receive(packet), lane: .control)
    }

    func takeBulk() async throws -> Data? {
        try await authorize()
        return try deliver(stream.takeBulk(), lane: .bulk)
    }

    private func deliver(_ frame: Data?, lane: RelayLane) throws -> Data? {
        guard let frame else { return nil }
        do {
            let object = try RelayObject(Data(frame.dropFirst(4)), limit: 16_777_216)
            if lane == .control && (object.fields["body"] != nil || object.fields["signature"] != nil) {
                throw try RelayAccessEnd.verify(object, host: host, transcript: transcript)
            }
            try requireRelay(object.text("type") != "access-ended")
            return frame
        } catch {
            stream.abort()
            throw error
        }
    }

    func endOfInput() -> RelayStream.End { stream.endOfInput() }
}
