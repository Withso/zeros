#if DEBUG
import Foundation
import ZerosCore

nonisolated extension SessionSample {
    static func chats(_ name: String) -> SessionSample? {
        switch name {
        case "chats": severalChats
        case "chats-idle": idleChat
        case "own-messages": longChat
        case "workspace-details": withPullRequest
        case "merge-question": asking(.merge(repository: nil))
        case "archive-question": asking(.archive)
        case "chat-closed": closedChat
        case "long-name": longName
        default: changes(name) ?? notices(name)
        }
    }

    /// The agent works in the chat on screen, and four others wait for you, have finished or rest. Six are closed.
    private static var severalChats: SessionSample {
        var sample = idleChat
        sample.live = .working
        sample.lives = ["bottom-bar": .waiting]
        sample.unseen = ["search-field"]
        sample.otherChats = [
            other("Bottom bar", ago: 600), other("Search field", ago: 3_000),
            other("Release notes", ago: day), other("First look at the code", ago: 2 * day),
            other("Try the glass bar", ago: day, closed: true), other("Pull to refresh timing", ago: day + 1, closed: true),
            other("Icon sizes", ago: 2 * day, closed: true), other("Which font on iPhone", ago: 2 * day + 1, closed: true),
            other("Test on iOS 26", ago: 3 * day, closed: true), other("Names of the menus", ago: 3 * day + 1, closed: true),
        ]
        return sample
    }

    /// Nothing runs, and everything about the chat and its workspace can be looked up.
    private static var idleChat: SessionSample {
        var sample = SessionSample(messages: finished)
        sample.chat = ["updatedAt": .integer(Int64(time(ago: 60)))]
        sample.otherChats = [other("Bottom bar", ago: 600)]
        sample.workspace = [
            "chatEdits": 1, "number": 12, "branch": "working-rows", "baseBranch": "main", "github": nil,
            "creatorUserId": "11111111-1111-4111-8111-111111111111", "createdAt": .string(morning(daysAgo: 2, 9, 12).ISO8601Format()),
        ]
        sample.answers = ["messages.prompts": ["prompts": .array(asked.enumerated().map { index, message in
            ["msgId": .string("asked-\(index)"), "text": .string(message.text), "createdAt": .integer(message.date)]
        })]]
        return sample
    }

    /// The chat that those messages were written in, each with a short answer, to jump about in.
    private static var longChat: SessionSample {
        var sample = idleChat
        for index in asked.indices { sample.senders["asked-\(index)"] = FixtureTransport.account.accountID }
        sample.messages = asked.enumerated().flatMap { index, message in
            [Message.user(message.text, id: "asked-\(index)"),
             .agent("Done, and checked on an iPhone. This is answer \(index + 1).\n\n" + (1...6).map { "- Step \($0) of it" }.joined(separator: "\n"))]
        }
        return sample
    }

    private static var withPullRequest: SessionSample {
        var sample = idleChat
        sample.workspace["github"] = [
            "repositoryId": "1", "branch": "working-rows", "baseBranch": "main", "prNumber": 1598, "prState": "open",
            "prUrl": "https://github.com/example/zeros/pull/1598",
        ]
        let pull: CloudJSONValue = [
            "number": 1598, "url": "https://github.com/example/zeros/pull/1598", "title": "Use the Run stream for working rows",
            "state": "ready", "baseBranch": "main", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "mergeableState": "clean",
            "canMerge": true,
        ]
        sample.answers["gh.prSync"] = pull
        sample.answers["gh.prGet"] = pull
        sample.answers["gh.prChecks"] = ["checks": []]
        return sample
    }

    private static func asking(_ question: WorkspaceQuestion) -> SessionSample {
        var sample = withPullRequest
        sample.question = question
        return sample
    }

    /// A chat that was closed yesterday, open to read.
    private static var closedChat: SessionSample {
        var sample = idleChat
        sample.title = "Try the glass bar"
        sample.chat = ["archived": true, "closedAt": .integer(Int64(time(ago: day))), "updatedAt": .integer(Int64(time(ago: day)))]
        return sample
    }

    private static var longName: SessionSample {
        var sample = idleChat
        sample.title = "Snapshots on both phones and in the gallery"
        sample.otherChats = [other("Working rows", ago: 600)]
        return sample
    }

    private static let day = 86_400.0

    private static func other(_ title: String, ago seconds: Double, closed: Bool = false) -> [String: CloudJSONValue] {
        ["id": .string(title.lowercased().replacing(" ", with: "-")), "title": .string(title), "archived": .bool(closed),
         "closedAt": closed ? .integer(Int64(time(ago: seconds))) : .null,
         "agentId": "claude", "updatedAt": .integer(Int64(time(ago: seconds)))]
    }

    private static func morning(daysAgo days: Int, _ hour: Int, _ minute: Int) -> Date {
        let calendar = Calendar.current, start = calendar.startOfDay(for: Date())
        return calendar.date(byAdding: DateComponents(day: -days, hour: hour, minute: minute), to: start) ?? start
    }

    private static var asked: [(text: String, date: Int64)] {
        [("how does the run stream loader work on iOS?", 2, 9, 12), ("and does it stop when Reduce Motion is on?", 2, 9, 20),
         ("use the run stream loader for working rows, and match the timing of the Mac", 2, 9, 31),
         ("move all loaders to one view and delete the old one", 1, 18, 4),
         ("go on with the pull to refresh", 0, 8, 40), ("then open a pull request", 0, 9, 2)]
            .map { ($0, Int64(morning(daysAgo: $1, $2, $3).timeIntervalSince1970 * 1000)) }
    }
}
#endif
