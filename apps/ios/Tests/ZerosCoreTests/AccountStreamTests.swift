import Foundation
import Testing
@testable import ZerosCore

struct AccountStreamTests {
    private let org = "22222222-2222-4222-8222-222222222222"
    private let one = "44444444-4444-4444-8444-444444444444"
    private let two = "66666666-6666-4666-8666-666666666666"
    private let start = Date(timeIntervalSince1970: 1_000)

    private func frame(_ json: String) throws -> AccountStreamServerFrame {
        try AccountStreamServerFrame.parse(Data(json.utf8))
    }

    private func sent(_ effects: [AccountStreamEffect]) throws -> [[String: CloudJSONValue]] {
        try effects.compactMap {
            guard case .send(let text) = $0 else { return nil }
            return try JSONDecoder().decode([String: CloudJSONValue].self, from: Data(text.utf8))
        }
    }

    private func readyFollower(features: String = #"["live-v1"]"#) throws -> (AccountStreamFollower, [AccountStreamEffect]) {
        var follower = AccountStreamFollower()
        #expect(follower.follow([AccountStreamTarget(organizationId: org, workspaceId: one)], now: start).isEmpty)
        let effects = follower.receive(try frame(#"{"type":"ready","state":"live","features":\#(features)}"#), now: start)
        return (follower, effects)
    }

    @Test func offeredURLMustBeTheAccountStreamOnAZerosTLSHost() {
        #expect(AccountStreamContract.offered("wss://realtime-alpha.zeros.build/v2/cloud/account-stream") != nil)
        #expect(AccountStreamContract.offered("ws://realtime-alpha.zeros.build/v2/cloud/account-stream") == nil)
        #expect(AccountStreamContract.offered("wss://zeros.build.example.test/v2/cloud/account-stream") == nil)
        #expect(AccountStreamContract.offered("wss://user:secret@realtime.zeros.build/v2/cloud/account-stream") == nil)
        #expect(AccountStreamContract.offered("wss://realtime.zeros.build/v1/other") == nil)
        #expect(AccountStreamContract.offered(nil) == nil)
    }

    @Test func securityReadyNamesTheOfferedAccountStreamOnlyWhenItIsSafe() {
        var offered = SecurityEventParser()
        for line in ["event: ready", #"data: {"cursor":3,"accountStreamUrl":"wss://realtime-alpha.zeros.build/v2/cloud/account-stream"}"#, ""] {
            offered.consume(line)
        }
        #expect(offered.end.ready && offered.end.accountStream?.host == "realtime-alpha.zeros.build")
        var foreign = SecurityEventParser()
        for line in ["event: ready", #"data: {"cursor":3,"accountStreamUrl":"wss://example.test/v2/cloud/account-stream"}"#, ""] {
            foreign.consume(line)
        }
        #expect(foreign.end.ready && foreign.end.accountStream == nil)
    }

    @Test func aChangeNamesItsWorkspaceOnceAndOtherDataNamesNone() {
        func hint(_ payload: String, after cursor: Int64 = 0) -> WorkspaceHint? {
            var parser = SecurityEventParser(cursor: cursor)
            for line in ["id: 8", "event: organization.data_changed", #"data: {"organizationId":"org","payload":\#(payload)}"#, ""] {
                parser.consume(line)
            }
            return parser.end.hint
        }
        let renamed = #"{"resource":"cloud_workspace","workspaceId":"ws","change":"updated"}"#
        #expect(hint(renamed) == WorkspaceHint(organizationID: "org", workspaceID: "ws"))
        #expect(hint(renamed, after: 8) == nil)
        #expect(hint(#"{"resource":"cloud_workspace","workspaceId":"ws","change":"deleted"}"#)?.deleted == true)
        #expect(hint(#"{"resource":"cloud_workspace","workspaceId":"ws","change":"updated","detail":false}"#) == nil)
        #expect(hint(#"{"resource":"repository_icon","workspaceId":"ws"}"#) == nil)
        #expect(hint("{") == nil)

        var parser = SecurityEventParser()
        for line in ["id: 8", "event: organization.data_changed", #"data: {"organizationId":"org","payload":\#(renamed)}"#, "",
                     "id: 9", "event: other", "data: {}", ""] { parser.consume(line) }
        #expect(parser.end.hint == nil)
    }

    @Test func nothingIsAskedBeforeReadyAndLiveIsRequestedOnlyWhenOffered() throws {
        let (_, effects) = try readyFollower()
        let frames = try sent(effects)
        #expect(frames == [["type": .string("subscribe"), "id": .string("s1"), "workspaces": .array([.string(one)]),
                            "live": .bool(true)]])
        let (_, plain) = try readyFollower(features: "[]")
        #expect(try sent(plain).first?["live"] == nil)
    }

    @Test func pagedAnswerWaitsForTheLastPageThenForwardsRevisionsAndLiveStates() throws {
        var (follower, _) = try readyFollower()
        let first = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":true,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[{"chatId":"a","revision":4,"queueRevision":2,"live":{"revision":7,"state":"working"}}]}]}
            """#), now: start)
        #expect(first.isEmpty)
        let early = follower.receive(try frame(#"{"type":"live","workspaceId":"\#(one)","chatId":"b","revision":3,"state":"waiting"}"#),
                                     now: start)
        #expect(early.isEmpty)
        let last = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[{"chatId":"b","revision":0,"queueRevision":1},{"chatId":"c","revision":2,"queueRevision":null}]}]}
            """#), now: start)
        let target = AccountStreamTarget(organizationId: org, workspaceId: one)
        #expect(last == [.messages(target, chatId: "a", revision: 4), .messages(target, chatId: "c", revision: 2),
                         .live([one: ["a": .working, "b": .waiting]])])
        let stale = follower.receive(try frame(#"{"type":"live","workspaceId":"\#(one)","chatId":"a","revision":6,"state":"idle"}"#),
                                     now: start)
        #expect(stale.isEmpty)
        let idle = follower.receive(try frame(#"{"type":"live","workspaceId":"\#(one)","chatId":"a","revision":8,"state":"idle"}"#),
                                    now: start)
        #expect(idle == [.live([one: ["b": .waiting]])])
    }

    /// A workspace at rest and one the stream can't speak for are told apart: only the first ends work seen before.
    @Test func liveStatesNameAWorkspaceAtRestAndLeaveOutOneNotAnswered() throws {
        var follower = AccountStreamFollower()
        _ = follower.follow([AccountStreamTarget(organizationId: org, workspaceId: one),
                             AccountStreamTarget(organizationId: org, workspaceId: two)], now: start)
        _ = follower.receive(try frame(#"{"type":"ready","state":"live","features":["live-v1"]}"#), now: start)
        let effects = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[{"chatId":"a","revision":0,"queueRevision":0}]},{"workspaceId":"\#(two)","history":true,
             "receipts":true,"chats":null}]}
            """#), now: start)
        #expect(effects == [.live([one: [:]])])
    }

    @Test func historyWithoutAGrantOrAnUnnamedChatListForwardsNoRevisions() throws {
        var (follower, _) = try readyFollower()
        let effects = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":false,
             "receipts":true,"chats":[{"chatId":"a","revision":4,"queueRevision":2}]}]}
            """#), now: start)
        #expect(!effects.contains { if case .messages = $0 { true } else { false } })
        var (other, _) = try readyFollower()
        let unnamed = other.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":null}]}
            """#), now: start)
        #expect(unnamed.isEmpty)
    }

    @Test func noticesForUnfollowedOrRefusedWorkspacesAreDropped() throws {
        var (follower, _) = try readyFollower()
        _ = follower.receive(try frame(#"{"type":"subscribed","id":"s1","more":false,"refused":["\#(one)"],"workspaces":[]}"#), now: start)
        #expect(follower.receive(try frame(#"{"type":"messages","workspaceId":"\#(one)","chatId":"a","revision":9}"#), now: start).isEmpty)
        #expect(follower.receive(try frame(#"{"type":"messages","workspaceId":"\#(two)","chatId":"a","revision":9}"#), now: start).isEmpty)
    }

    @Test func removalHidesTheWorkspaceAndStopsItsNotices() throws {
        var (follower, _) = try readyFollower()
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[{"chatId":"a","revision":0,"queueRevision":0,"live":{"revision":1,"state":"working"}}]}]}
            """#), now: start)
        let removed = follower.receive(try frame(#"{"type":"removed","workspaceId":"\#(one.uppercased())"}"#), now: start)
        #expect(removed == [.removed(workspaceId: one), .live([:])])
        #expect(follower.receive(try frame(#"{"type":"messages","workspaceId":"\#(one)","chatId":"a","revision":9}"#), now: start).isEmpty)
    }

    @Test func pausedProvesNothingAndResyncAsksAgainAndReconcilesTheOpenChat() throws {
        var (follower, _) = try readyFollower()
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[{"chatId":"a","revision":0,"queueRevision":0,"live":{"revision":1,"state":"working"}}]}]}
            """#), now: start)
        #expect(follower.receive(try frame(#"{"type":"state","state":"paused"}"#), now: start) == [.live([:])])
        let resync = follower.receive(try frame(#"{"type":"state","state":"resync"}"#), now: start.addingTimeInterval(1))
        #expect(resync.first == .resynced)
        #expect(try sent(resync).map { $0["type"] } == [.string("subscribe")])
    }

    /// Mirrors the Mac's `accountStreamProvesHistory`: only an open, live stream whose last complete answer granted history
    /// proves a workspace. Everything else either waits for that answer or proves nothing.
    @Test func coverageIsProvenOnlyByALiveCompleteAnswerThatGrantsHistory() throws {
        var follower = AccountStreamFollower()
        #expect(follower.coverage(of: one) == .unproven)
        _ = follower.follow([AccountStreamTarget(organizationId: org, workspaceId: one),
                             AccountStreamTarget(organizationId: org, workspaceId: two)], now: start)
        #expect(follower.coverage(of: one) == .pending)
        _ = follower.receive(try frame(#"{"type":"ready","state":"live","features":["live-v1"]}"#), now: start)
        #expect(follower.coverage(of: one.uppercased()) == .pending)
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":true,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[{"chatId":"a","revision":4,"queueRevision":2}]}]}
            """#), now: start)
        #expect(follower.coverage(of: one) == .pending)
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(two)","history":true,
             "receipts":true,"chats":null}]}
            """#), now: start)
        #expect(follower.coverage(of: one.uppercased()) == .proven)
        // More chats than the answer could name: no baseline for any of them.
        #expect(follower.coverage(of: two) == .unproven)
        #expect(follower.coverage(of: "88888888-8888-4888-8888-888888888888") == .unproven)

        _ = follower.receive(try frame(#"{"type":"state","state":"paused"}"#), now: start)
        #expect(follower.coverage(of: one) == .unproven)
        _ = follower.receive(try frame(#"{"type":"state","state":"resync"}"#), now: start.addingTimeInterval(1))
        #expect(follower.coverage(of: one) == .pending)
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s2","more":false,"refused":["\#(two)"],"workspaces":[{"workspaceId":"\#(one)",
             "history":false,"receipts":true,"chats":[]}]}
            """#), now: start)
        // Admitted without a history grant, or refused (not admitted now, or over the stream's limit): nothing proven.
        #expect(follower.coverage(of: one) == .unproven)
        #expect(follower.coverage(of: two) == .unproven)

        _ = follower.receive(try frame(#"{"type":"state","state":"resync"}"#), now: start.addingTimeInterval(2))
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s3","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":false,"chats":[]}]}
            """#), now: start)
        #expect(follower.coverage(of: one) == .proven)
        _ = follower.receive(try frame(#"{"type":"removed","workspaceId":"\#(one)"}"#), now: start)
        #expect(follower.coverage(of: one) == .unproven)
        follower.opened()
        #expect(follower.coverage(of: one) == .pending)
    }

    /// Live states are proven only by a live stream that offers them, once a complete answer named every chat: then a
    /// chat with none is idle. History alone proves nothing about them, and neither does a live frame before the answer.
    @Test func liveStatesAreProvenOnlyByACompleteAnswerOfAStreamThatOffersThem() throws {
        var plain = try readyFollower(features: "[]").0
        _ = plain.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":[]}]}
            """#), now: start)
        #expect(plain.coverage(of: one) == .proven && !plain.provesLive(of: one))

        var (follower, _) = try readyFollower()
        #expect(!follower.provesLive(of: one))
        _ = follower.receive(try frame(#"""
            {"type":"live","workspaceId":"\#(one)","chatId":"a","revision":2,"state":"working"}
            """#), now: start)
        #expect(!follower.provesLive(of: one))
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s1","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":false,
             "receipts":true,"chats":[]}]}
            """#), now: start)
        #expect(follower.provesLive(of: one.uppercased()) && !follower.provesLive(of: two))
        _ = follower.receive(try frame(#"{"type":"state","state":"paused"}"#), now: start)
        #expect(!follower.provesLive(of: one))
        _ = follower.receive(try frame(#"{"type":"state","state":"resync"}"#), now: start.addingTimeInterval(1))
        #expect(!follower.provesLive(of: one))
        _ = follower.receive(try frame(#"""
            {"type":"subscribed","id":"s2","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(one)","history":true,
             "receipts":true,"chats":null}]}
            """#), now: start)
        // More chats than the answer could name: one it leaves out isn't known to be idle.
        #expect(!follower.provesLive(of: one))
    }

    @Test func followChangesAreSpacedAndBatchedWithinTheRequestBudget() throws {
        var (follower, _) = try readyFollower()
        let many = (0..<600).map { AccountStreamTarget(organizationId: org, workspaceId: String(format: "00000000-0000-4000-8000-%012d", $0)) }
        #expect(follower.follow(many, now: start.addingTimeInterval(1)) == [.followAt(start.addingTimeInterval(3))])
        let effects = follower.resumeFollow(now: start.addingTimeInterval(3))
        let frames = try sent(effects)
        #expect(frames.map { $0["type"] } == [.string("unsubscribe"), .string("subscribe"), .string("subscribe")])
        let counts = frames.compactMap { frame -> Int? in
            if case .array(let ids) = frame["workspaces"] { return ids.count }
            return nil
        }
        #expect(counts == [1, 256, 256])
    }

    @Test func aWorkspaceWantedAgainBeforeItWasDroppedIsAskedForAnew() throws {
        var (follower, _) = try readyFollower()
        let target = AccountStreamTarget(organizationId: org, workspaceId: one)
        #expect(follower.follow([], now: start.addingTimeInterval(1)) == [.followAt(start.addingTimeInterval(3))])
        #expect(follower.follow([target], now: start.addingTimeInterval(2)) == [.followAt(start.addingTimeInterval(3))])
        let frames = try sent(follower.resumeFollow(now: start.addingTimeInterval(3)))
        #expect(frames.map { $0["type"] } == [.string("unsubscribe"), .string("subscribe")])
        guard case .string(let id)? = frames.last?["id"] else { Issue.record("no id"); return }
        let answer = #"{"type":"subscribed","id":"\#(id)","workspaces":[{"workspaceId":"\#(one)","history":true,"receipts":true,"#
            + #""chats":[{"chatId":"chat","revision":0,"live":{"revision":2,"state":"working"}}]}],"refused":[],"more":false}"#
        #expect(follower.receive(try frame(answer), now: start) == [.live([one: ["chat": .working]])])
    }

    @Test func expiringRenewsOnlyWhenOfferedAndOnlyWithAFreshToken() throws {
        var (plain, _) = try readyFollower()
        #expect(plain.receive(.expiring, now: start).isEmpty)
        var (follower, _) = try readyFollower(features: #"["reauth-v1"]"#)
        #expect(follower.receive(.expiring, now: start) == [.renew])
        #expect(follower.receive(.expiring, now: start).isEmpty)
        let renewal = try sent(follower.renew(token: "fresh", now: start))
        #expect(renewal == [["type": .string("reauthenticate"), "id": .string("r2"), "token": .string("fresh")]])
        _ = follower.receive(try frame(#"{"type":"reauthenticated","id":"r2","closesAt":5}"#), now: start)
        #expect(follower.receive(.expiring, now: start) == [.renew])
        #expect(follower.renew(token: nil, now: start).isEmpty)
    }

    @Test func unknownFramesAreIgnoredAndMalformedKnownFramesThrow() throws {
        #expect(try frame(#"{"type":"topic.message","topic":"security","event":"x","data":{}}"#) == .ignored)
        #expect(throws: (any Error).self) { try frame(#"{"type":"messages","workspaceId":"x"}"#) }
        #expect(throws: (any Error).self) { try frame("not json") }
    }
}
