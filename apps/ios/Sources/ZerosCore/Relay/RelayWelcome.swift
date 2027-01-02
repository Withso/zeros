import Foundation

struct RelayGrant: RelayPrivate {
    let epoch: Int64
    let expires: Int64?
    let repositories: [String: [String]]

    init(_ object: RelayObject) throws {
        var keys: Set<String> = ["grantEpoch", "repositories"]
        if object.fields["expiresAt"] != nil {
            keys.insert("expiresAt")
            expires = try object.number("expiresAt")
        } else { expires = nil }
        try object.check(keys)
        epoch = try object.number("grantEpoch")
        guard epoch > 0, let repositories = object.fields["repositories"] as? [String: [String]] else {
            throw RelayError.invalid
        }
        let allowed: Set<String> = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"]
        for (name, list) in repositories {
            try requireRelay((1...256).contains(name.utf16.count) && (1...7).contains(list.count)
                             && list.allSatisfy(allowed.contains))
        }
        self.repositories = repositories
    }
}

struct RelayWelcome: RelayPrivate {
    let grant: RelayGrant
    let session: RelayPass
    let reentry: RelayPass

    init(_ body: RelayObject, controller: String, room: Data, now: Int64) throws {
        try body.check(["type", "controllerId", "grant", "session", "reentry"])
        try requireRelay(body.text("type") == "welcome" && body.text("controllerId") == controller)
        grant = try RelayGrant(RelayObject(field: body.fields["grant"]))
        session = try RelayPass(RelayObject(field: body.fields["session"]), room: room, scope: .session, now: now)
        reentry = try RelayPass(RelayObject(field: body.fields["reentry"]), room: room, scope: .reentry, now: now)
        try requireRelay(session.epoch == reentry.epoch && session.id != reentry.id)
        if let limit = grant.expires { try requireRelay(max(session.expires, reentry.expires) <= limit) }
    }
}
