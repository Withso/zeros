import CryptoKit
import Foundation

struct RelayPin: RelayPrivate {
    let host: String
    let profile: String
    let controller: String
    let controllerKey: Data
    let certificate: RelayCertificate
}

final class RelayAdmission: RelayPrivate {
    enum Result: RelayPrivate {
        case admitted(RelayConnection, RelayWelcome, boot: String, transcript: Data)
        case refreshed(RelayWelcome)
        case ended(String)
    }

    private enum Phase { case handshake, challenge, welcome, consumed }
    private var phase = Phase.handshake
    private let pin: RelayPin
    private let pass: RelayPass
    private let signer: DeviceSigner
    private let clock: RelayClock
    private let id: RelayID
    private let noise: NoiseNK
    private let nonce: String
    private var expired: () -> Bool
    private var stream: RelayStream?
    private var binding = Data()
    private var transcript = Data()
    private var boot = ""
    let message: Data

    init(pin: RelayPin, pass: RelayPass, signer: DeviceSigner, id: RelayID, clock: RelayClock = .system) throws {
        for value in [pin.host, pin.profile, pin.controller] { try checkRelayID(value) }
        let cert = pin.certificate
        let now = clock.wall()
        try requireRelay(cert.valid(now) && pass.room == cert.context.room && now < pass.expires
                         && signer.publicKey.count == 32 && pin.controllerKey == signer.publicKey)
        self.pin = pin
        self.pass = pass
        self.signer = signer
        self.id = id
        self.clock = clock
        expired = clock.deadline(after: 10_000)
        nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).relayEncoded }
        noise = try NoiseNK(context: cert.context, responder: cert.relayKey)
        message = try id.handshake(noise.message)
    }

    static func accessProof(_ binding: Data) -> Data { relayDomain("device-access") + binding }

    private func check() throws {
        let now = clock.wall()
        try requireRelay(!Task.isCancelled && !expired() && now < pass.expires && pin.certificate.valid(now)
                         && stream?.active != false)
    }

    private func consume(_ expected: Phase) throws {
        let previous = phase
        phase = .consumed
        try requireRelay(previous == expected)
        try check()
    }

    private func sign(_ message: Data, until deadline: Int64 = .max) async throws -> Data {
        try requireRelay(await signer.current())
        try check()
        try requireRelay(clock.wall() < deadline)
        let signature = try await signer.sign(message)
        try requireRelay(await signer.current())
        try check()
        try requireRelay(clock.wall() < deadline)
        return signature
    }

    private func send(_ object: [String: Any], next: Phase) throws -> Data {
        try check()
        guard let stream else { throw RelayError.invalid }
        try stream.queue(.control, relayFrame(relayJSON(object)))
        guard let result = try stream.next() else { throw RelayError.invalid }
        phase = next
        expired = clock.deadline(after: 15_000)
        return result
    }

    private func receive(_ packet: Data) throws -> RelayObject {
        guard let frame = try stream?.receive(packet) else { throw RelayError.invalid }
        return try RelayObject(Data(frame.dropFirst(4)))
    }

    private func fail() -> RelayError {
        stream?.abort()
        phase = .consumed
        return .invalid
    }

    func introduce(_ response: Data, budget: RelayBudget = RelayBudget()) async throws -> Data {
        do {
            try consume(.handshake)
            let session = try noise.finish(id.readHandshake(response))
            stream = RelayStream(id: id, session: session, budget: budget)
            binding = session.binding
            let proof = try await sign(Self.accessProof(binding))
            return try send(["type": "introduce", "protocol": "zeros.remote", "versions": [4], "mode": "admit",
                             "nonce": nonce, "controllerKey": signer.publicKey.relayEncoded, "proof": proof.relayEncoded],
                            next: .challenge)
        } catch { throw fail() }
    }

    func answer(_ packet: Data) async throws -> Data {
        do {
            try consume(.challenge)
            let c = try receive(packet)
            try c.check(["type", "protocol", "version", "hostVersions", "hostId", "profileId", "bootId",
                         "hostKey", "nonce", "expiresAt"])
            let cert = pin.certificate
            let host = cert.hostKey.relayEncoded
            let expires = try c.number("expiresAt")
            guard try c.text("type") == "challenge", try c.text("protocol") == "zeros.remote",
                  try c.number("version") == 4, c.fields["hostVersions"] as? [Int] == [4],
                  try c.text("hostId") == pin.host, try c.text("profileId") == pin.profile,
                  try c.text("hostKey") == host, clock.wall() < expires else { throw RelayError.invalid }
            boot = try c.text("bootId")
            try checkRelayID(boot)
            let challenge = try c.bytes("nonce", 32).relayEncoded
            let fields: [Any] = ["zeros.remote.transcript.v4", "admit", 4, [4], [4], pin.host, pin.profile, boot,
                                 host, challenge, expires, nonce, pin.controller, signer.publicKey.relayEncoded, "relay",
                                 binding.relayEncoded, cert.context.room.relayEncoded, cert.context.environment.rawValue,
                                 cert.context.generation]
            transcript = try relayJSON(fields)
            let signature = try await sign(relaySigned("controller-hello", NSNull(), transcript: transcript), until: expires)
            return try send(["type": "hello", "controllerKey": signer.publicKey.relayEncoded,
                             "controllerId": pin.controller, "signature": signature.relayEncoded], next: .welcome)
        } catch { throw fail() }
    }

    func verify(_ packet: Data) async throws -> Result {
        do {
            try consume(.welcome)
            let envelope = try receive(packet)
            try envelope.check(["body", "signature"])
            let body = try RelayObject(field: envelope.fields["body"])
            guard let stream else { throw RelayError.invalid }
            let host = pin.certificate.hostKey
            if try body.text("type") == "access-ended" {
                let reason = try RelayAccessEnd.verify(envelope, host: host, transcript: transcript)
                try requireRelay(await signer.current())
                try check()
                stream.abort()
                return .ended(reason.rawValue)
            }
            let welcome = try RelayWelcome(body, controller: pin.controller,
                                           room: pin.certificate.context.room, now: clock.wall())
            try envelope.verify("host-welcome", host: host, body: body.fields, transcript: transcript)
            try requireRelay(await signer.current())
            try check()
            try requireRelay(clock.wall() < min(welcome.session.expires, welcome.reentry.expires))
            guard pass.scope == .session else {
                stream.abort()
                return .refreshed(welcome)
            }
            try stream.admit()
            self.stream = nil
            let connection = RelayConnection(stream: stream, signer: signer, host: host, transcript: transcript,
                                             grant: welcome.grant, clock: clock)
            return .admitted(connection, welcome, boot: boot, transcript: transcript)
        } catch { throw fail() }
    }
}
