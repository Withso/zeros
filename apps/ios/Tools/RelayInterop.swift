import CryptoKit
import Foundation

private func readBytes(_ count: Int) throws -> Data {
    var result = Data()
    while result.count < count {
        guard let more = try FileHandle.standardInput.read(upToCount: count - result.count), !more.isEmpty else {
            throw RelayError.invalid
        }
        result += more
    }
    return result
}

private func packet() throws -> Data {
    let size = try readBytes(4).reduce(0) { $0 * 256 + Int($1) }
    try requireRelay(size <= 200_000)
    return try readBytes(size)
}

private func send(_ data: Data) throws {
    let length = withUnsafeBytes(of: UInt32(data.count).bigEndian) { Data($0) }
    try FileHandle.standardOutput.write(contentsOf: length + data)
}

private func uid(_ id: Int) -> String { "00000000-0000-4000-8000-00000000000\(id)" }

private func answer() throws -> Data {
    try relayFrame(relayJSON([
        "type": "answer", "id": "a",
        "request": [
            "principal": ["hostId": uid(1), "profileId": uid(2), "controllerId": uid(4), "grantEpoch": 8],
            "answer": ["destination": ["hostId": uid(1), "workspaceId": uid(5)], "requestId": uid(8),
                       "resolverEpoch": 1, "turnId": uid(7), "kind": "permission"],
            "response": ["decision": "allow"],
        ],
    ] as [String: Any]))
}

private func stop() throws -> Data {
    try relayFrame(relayJSON([
        "type": "operate", "id": "b", "params": ["chatId": uid(6), "turnId": uid(7)],
        "request": [
            "principal": ["hostId": uid(1), "profileId": uid(2), "controllerId": uid(4), "grantEpoch": 8],
            "destination": ["kind": "workspace", "hostId": uid(1), "workspaceId": uid(5)],
            "operationId": uid(9), "operation": "AGENT_CANCEL", "payloadDigest": String(repeating: "0", count: 64),
        ],
    ] as [String: Any]))
}

private func result(_ id: String, _ name: String) throws -> Data {
    try relayFrame(Data(#"{"type":"result","id":"\#(id)","result":{"ok":true,"result":{"\#(name)":true}}}"#.utf8))
}

private func rejects(_ action: () async throws -> Void) async throws {
    do { try await action() }
    catch RelayError.invalid { return }
    throw RelayError.invalid
}

private actor Signing {
    let key = Curve25519.Signing.PrivateKey()
    var current = true
    var calls = 0
    let invalidateAt: Int?

    init(_ mode: String) {
        invalidateAt = mode == "lostIntro" ? 1 : mode == "lostHello" ? 2 : nil
    }

    func invalidate() { current = false }

    func sign(_ data: Data) throws -> Data {
        calls += 1
        let signature = try key.signature(for: data)
        if calls == invalidateAt { invalidate() }
        return signature
    }

    func signer() -> DeviceSigner {
        DeviceSigner(publicKey: key.publicKey.rawRepresentation, current: { await self.current }) { try await self.sign($0) }
    }
}

private func run(_ mode: String) async throws {
    let now: Int64 = 1_800_000_000_000
    var elapsed: Int64 = 0
    var wall = now
    let clock = RelayClock(wall: { wall }, elapsed: { elapsed })
    let signing = Signing(mode)
    let signer = await signing.signer()
    let room = Data(0..<16)
    let rotation = try RelayKeyRotation(environment: .dev, room: room, hostKey: packet())
    let cert = try rotation.accept(packet(), now: now)
    let pin = RelayPin(host: uid(1), profile: uid(2), controller: uid(4), controllerKey: signer.publicKey, certificate: cert)
    let pass = try RelayPass(packet(), room: room, scope: mode == "refresh" ? .reentry : .session, now: now)
    let admission = try RelayAdmission(pin: pin, pass: pass, signer: signer, id: .init(stream: 17, generation: 3), clock: clock)
    try send(signer.publicKey)
    try send(admission.message)
    let response = try packet()
    if mode == "lateNoise" {
        elapsed = 10_000
        try await rejects { _ = try await admission.introduce(response) }
        return
    }
    if mode == "stale" || mode == "lostIntro" {
        if mode == "stale" { await signing.invalidate() }
        try await rejects { _ = try await admission.introduce(response) }
        try requireRelay(await signing.calls == (mode == "stale" ? 0 : 1))
        return
    }
    try await send(admission.introduce(response))
    let challenge = try packet()
    if ["wrongPin", "expired", "lateChallenge", "downgrade"].contains(mode) {
        if mode == "lateChallenge" { elapsed = 15_000 }
        try await rejects { _ = try await admission.answer(challenge) }
        try await rejects { _ = try await admission.answer(challenge) }
        return
    }
    if mode == "staleHello" || mode == "lostHello" {
        if mode == "staleHello" { await signing.invalidate() }
        try await rejects { _ = try await admission.answer(challenge) }
        try requireRelay(await signing.calls == (mode == "staleHello" ? 1 : 2))
        return
    }
    try await send(admission.answer(challenge))
    if mode == "lateHello" { return }
    let reply = try packet()
    if ["badSignature", "badGrant", "staleWelcome", "lateReply", "wrongRoom", "wrongEpoch"].contains(mode) {
        if mode == "staleWelcome" { await signing.invalidate() }
        if mode == "lateReply" { elapsed = 15_000 }
        try await rejects { _ = try await admission.verify(reply) }
        return
    }
    switch try await admission.verify(reply) {
    case .ended(let reason):
        try requireRelay(mode == "ended" && reason == "revoked")
    case .refreshed:
        try requireRelay(mode == "refresh")
    case .admitted(let stream, _, let boot, let transcript):
        try requireRelay(boot == uid(3))
        try send(transcript)
        let answer = try answer()
        func sendNext() async throws {
            guard let data = try await stream.next() else { throw RelayError.invalid }
            try send(data)
        }
        if ["staleQueue", "staleSend", "grantSend", "staleRead", "grantRead", "staleBulk"].contains(mode) {
            if mode == "staleSend" || mode == "grantSend" { try await stream.queue(answer) }
            if mode == "staleBulk" { _ = try await stream.receive(packet()) }
            if mode.hasPrefix("grant") { wall += 1000 }
            else { await signing.invalidate() }
            try await rejects {
                switch mode {
                case "staleQueue": try await stream.queue(answer)
                case "staleSend", "grantSend": _ = try await stream.next()
                case "staleBulk": _ = try await stream.takeBulk()
                default: _ = try await stream.receive(packet())
                }
            }
            try requireRelay(!stream.active)
            return
        }
        if mode.hasPrefix("endAfter") {
            try await stream.queue(answer)
            _ = try await stream.receive(packet())
            let end = try packet()
            if mode.hasPrefix("endAfterExpiry") { wall += 1000 }
            if mode == "endAfterExpiryStale" { await signing.invalidate() }
            if mode == "endAfterExpiryClosed" { try await rejects { _ = try await stream.next() } }
            if mode == "endAfterExpiry" {
                do {
                    _ = try await stream.receive(end)
                    throw RelayError.invalid
                } catch RelayAccessEnd.expired {}
            } else if mode == "endAfterWrongLane" {
                _ = try await stream.takeBulk()
                _ = try await stream.receive(end)
                try await rejects { _ = try await stream.takeBulk() }
            } else if mode == "endAfterWelcome" {
                do {
                    _ = try await stream.receive(end)
                    throw RelayError.invalid
                } catch RelayAccessEnd.revoked {}
            } else {
                try await rejects { _ = try await stream.receive(end) }
            }
            try requireRelay(!stream.active)
            try await rejects { _ = try await stream.takeBulk() }
            try await rejects { _ = try await stream.next() }
            try await rejects { _ = try await stream.receive(packet()) }
            return
        }
        try await stream.queue(answer)
        try await sendNext()
        if mode.hasSuffix("Host") { return }
        if mode.hasSuffix("Device") {
            if mode == "replayDevice" { try requireRelay(try await stream.receive(packet()) == result("a", "answered")) }
            let bad = try packet()
            try await rejects { _ = try await stream.receive(bad) }
            try requireRelay(!stream.active)
            return
        }
        try requireRelay(mode == "exchange")
        try requireRelay(try await stream.receive(packet()) == result("a", "answered"))
        try await stream.queue(stop())
        try await sendNext()
        try requireRelay(try await stream.receive(packet()) == result("b", "cancelled"))
        let prefix = Data(#"{"type":"event","data":""#.utf8)
        let bulk = try relayFrame(prefix + Data(repeating: 37, count: 160_000 - prefix.count - 2) + Data([34, 125]))
        try await stream.queue(bulk)
        for _ in 0..<3 { try await sendNext() }
        _ = try await stream.receive(packet())
        for _ in 0..<3 { _ = try await stream.receive(packet()) }
        try requireRelay(try await stream.takeBulk() == bulk)
        try await sendNext()
        _ = try await stream.receive(packet())
        try requireRelay(stream.endOfInput() == .closed)
    }
}

@main
private enum Interop {
    static func main() async {
        guard isatty(STDOUT_FILENO) == 0 else { exit(1) }
        do {
            while true {
                let input = try packet()
                if input.isEmpty { return }
                try await run(String(decoding: input, as: UTF8.self))
                try send(Data())
            }
        } catch { exit(1) }
    }
}
