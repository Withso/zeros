import Testing
@testable import ZerosCore

struct SecurityEventTests {
    private func read(_ event: String, id: Int = 8, after cursor: Int64 = 7) -> SecurityEventEnd {
        var parser = SecurityEventParser(cursor: cursor)
        for line in ["id: \(id)", "event: \(event)", "data: {}", ""] { parser.consume(line) }
        return parser.end
    }

    @Test(arguments: ["account.authorization_changed", "organization.access_revoked", "organization.authorization_changed"])
    func aChangeOfWhatTheAccountMayOpenIsReadAgainLikeAGap(event: String) {
        let end = read(event)
        #expect(end.gap && end.cursor == 8)
        // The sign-in itself is not in question.
        #expect(!end.authorityHint && end.hint == nil)
        // One that was read before says nothing new.
        #expect(!read(event, id: 7).gap)
    }

    @Test func anUnknownEventOnlyMovesTheCursor() {
        let end = read("organization.something_new")
        #expect(!end.gap && !end.authorityHint && end.hint == nil && end.cursor == 8)
    }

    @Test func theNextEventStartsWithoutAGap() {
        var parser = SecurityEventParser(cursor: 7)
        for line in ["id: 8", "event: organization.access_revoked", "data: {}", ""] { parser.consume(line) }
        #expect(parser.end.gap)
        for line in ["id: 9", "event: other", "data: {}", ""] { parser.consume(line) }
        #expect(!parser.end.gap && parser.end.cursor == 9)
    }
}
