import Foundation

/// Every message of a chat, for a copy of all of it. The screen holds only what was scrolled to.
public struct WholeChat: Sendable {
    /// Oldest first.
    public let rows: [CloudMessageRow]
    /// The oldest are missing: they couldn't be read, or are more than a copy can hold.
    public let isCut: Bool

    public enum Failure: Error { case unreadable }

    /// More than this many characters of stored messages are more than a copy holds in the end.
    public static let longest = 4_000_000

    init(rows: [CloudMessageRow], isCut: Bool) { (self.rows, self.isCut) = (rows, isCut) }

    /// Takes what the phone holds and reads the rest, from the end back. Older messages don't change, so only a chat
    /// that got shorter meanwhile is read anew. When reading breaks off, the newest part is the answer.
    public static func read(_ chat: String, held: TranscriptSnapshot?, longest: Int = longest,
                            range: @Sendable (CloudHistoryRequest) async throws -> TranscriptRange) async throws -> WholeChat {
        var held = held
        for _ in 0..<3 {
            do { return try await once(chat, held: held, longest: longest, range: range) }
            catch is Shorter { held = nil }
        }
        throw Failure.unreadable
    }

    private struct Shorter: Error {}

    private static func once(_ chat: String, held: TranscriptSnapshot?, longest: Int,
                             range: @Sendable (CloudHistoryRequest) async throws -> TranscriptRange) async throws -> WholeChat {
        var known = held?.rows ?? [:]
        let count = if let held { held.messageCount } else { try await range(.range(chatId: chat, fromIndex: 0, toIndex: 0)).messageCount }
        var newestFirst: [CloudMessageRow] = []
        var length = 0, next = count - 1
        while next >= 0 {
            try Task.checkCancellation()
            if let row = known[next] {
                length += row.payload.utf16.count
                if length > longest, !newestFirst.isEmpty { return whole(newestFirst, isCut: true) }
                newestFirst.append(CloudMessageRow(msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt))
                next -= 1
                continue
            }
            var start = max(0, next + 1 - CloudHistoryRequest.rangeLimit)
            while known[start] != nil { start += 1 }
            do {
                let page = try await range(.range(chatId: chat, fromIndex: start, toIndex: next + 1))
                guard page.messageCount >= count else { throw Shorter() }
                for row in page.rows { known[row.index] = row }
                guard known[next] != nil else { throw Failure.unreadable }
            } catch let error as Shorter {
                throw error
            } catch {
                try Task.checkCancellation()
                if newestFirst.isEmpty { throw error }
                return whole(newestFirst, isCut: true)
            }
        }
        return whole(newestFirst, isCut: false)
    }

    private static func whole(_ newestFirst: [CloudMessageRow], isCut: Bool) -> WholeChat {
        WholeChat(rows: newestFirst.reversed(), isCut: isCut)
    }
}
