#if DEBUG
import Foundation
import SwiftUI
import UIKit
import ZerosCore

/// The message field in a chat, with what a drawing holds: `-session-sample composer-35`. What a drawing shows only
/// after a tap, such as a menu, a list or the photos panel, starts from the one before it.
extension SessionSample {
    nonisolated static func composer(_ name: String) -> SessionSample? {
        guard let number = composerNumber(name) else { return nil }
        var sample = SessionSample(messages: finished)
        sample.uploads = FixtureAttachments()
        sample.answers = [
            "file.tree": ["files": ["Mac/desktop/src/renderer/shared/puzzle/", "Mac/desktop/src/renderer/shared/ui/puzzle-motion.ts",
                                    "apps/ios/Tests/puzzle-vectors.json", "apps/ios/App/Design/PuzzleGlyph.swift",
                                    "apps/ios/App/Design/ActivityLead.swift", "README.md"]],
            "skills.list": ["skills": [
                ["id": "zeros-ui", "name": "zeros-ui", "description": "Zeros design system"],
                ["id": "zeros-workspaces", "name": "zeros-workspaces", "description": "Local and Cloud workspaces"],
            ]],
            "file.read": ["kind": "text", "content": "struct ActivityLead: View {\n    let since: Date\n}\n"],
            "pullRequests": ["pullRequests": [["number": 1604, "title": "Bottom bar on iPad", "isDraft": false],
                                              ["number": 1611, "title": "Icons in the menu", "isDraft": false]]],
            "branchPullRequests": ["result": [["number": 1602, "title": "Icons on Home", "state": "merged"]]],
        ]
        sample.otherChats = [other("bottom-bar", "Bottom bar", hours: 24), other("release-notes", "Release notes", hours: 48)]
        sample.workspace["github"] = .null
        switch number {
        case 5:
            // Start with the editor in place instead of opening it after the clipboard answers.
            sample.draft = ComposerWordsLab.long
            sample.focusesDraft = true
        case 6:
            sample.messages = []
            sample.title = "New chat"
            sample.chat = ["agentId": nil, "agentName": nil, "model": nil]
        case 8, 9, 11, 51: sample.live = .working
        case 49: sample.workspace["state"] = "stopped"
        case 48: sample.online = false
        // No answer comes, so the list can't load.
        case 55: sample.answers["file.tree"] = nil
        case 72: sample.failing = [.agents]
        default: break
        }
        return sample
    }

    private nonisolated static func composerNumber(_ name: String) -> Int? {
        guard name.hasPrefix("composer-") else { return nil }
        return Int(name.dropFirst("composer-".count))
    }

    private nonisolated static func other(_ id: String, _ title: String, hours: Double) -> [String: CloudJSONValue] {
        ["id": .string(id), "title": .string(title), "agentId": "claude", "agentName": "Claude Code", "model": "claude-opus-5-5",
         "createdAt": .integer(Int64(time(ago: hours * 3_600))), "updatedAt": .integer(Int64(time(ago: hours * 3_600))),
         "historyCache": ["revision": 1, "messageCount": .integer(Int64(finished.count))]]
    }

    @MainActor private static var filled: Set<ChatCacheKey> = []

    /// Puts into the field what the drawing holds.
    @MainActor static func fill(_ model: SessionModel) async {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("-fixture-copied-picture"), model.key.chatID == "chat-1", filled.insert(model.key).inserted {
            await ComposerAddLab.copyPicture(for: .shared)
        }
        guard let flag = arguments.firstIndex(of: "-session-sample"), arguments.indices.contains(flag + 1) else { return }
        // What an earlier test copied would offer itself above the field.
        await ComposerPasteOffer.forget()
        ComposerPasteOffer.shared.look()
        // The field comes a second time once the chat is read, and Send tapped twice stops the message.
        guard let number = composerNumber(arguments[flag + 1]), filled.insert(model.key).inserted else { return }
        let composer = model.composer
        switch number {
        case 2, 6: model.fieldFocused = true
        case 3, 4, 12, 13, 14, 52, 56, 60, 61, 62, 63, 64:
            let words = ComposerWordsLab.sample("words-\(number)")
            composer.show(words.text, [])
            model.fieldFocused = true
            composer.selection = words.selection
        case 7: composer.show(ComposerText("use the run stream for working rows, and match the timing"), [])
        case 9:
            composer.show(ComposerText("also update the gallery"), [])
            model.fieldFocused = true
        case 11:
            let tiles = ComposerTilesSample()
            await tiles.fill(34)
            await keep(tiles, in: composer)
            let message = ComposerMessage(ComposerText("then open a pull request as a draft"), items: tiles.items.map(placed))
            model.edit(queued: "queued", CloudPromptRequest(
                chatId: chatID, userMessageId: "queued", agentId: .claude, prompt: message.prompt, startedAt: 0, bubble: message.bubble))
        case 22:
            composer.show(ComposerText("yes, do that for Home and Search"), [])
            composer.addQuote("I would switch them too")
            model.fieldFocused = true
        case 23:
            composer.show(ComposerText("can you fix this one?"), [])
            composer.addText("use the shared timing", kind: .comment, name: "pr1598-ActivityLead.swift-L42.md",
                             label: "Maya: use the shared timing", detail: "ActivityLead.swift, line 42")
            model.fieldFocused = true
        case 30:
            composer.show(ComposerText("why does this build fail?"), [])
            composer.addPasted((1...214).map { "\($0): error" }.joined(separator: "\n"))
            model.fieldFocused = true
        case 10, 34...51:
            let tiles = ComposerTilesSample()
            await tiles.fill(number)
            await keep(tiles, in: composer)
            composer.show(ComposerText(tiles.words), tiles.items, waits: tiles.waits)
            if number == 50 { composer.note = .leftOut(12) }
            if ![41, 51].contains(number) { model.fieldFocused = true }
            if number == 10 { model.send() }
        default: break
        }
    }

    @MainActor private static func keep(_ tiles: ComposerTilesSample, in composer: ComposerModel) async {
        for item in tiles.items where item.file != nil {
            guard let url = tiles.url(item) else { continue }
            try? await composer.files.copy(url, as: item.id, in: composer.key)
        }
    }

    private static func placed(_ item: ComposerItem) -> ComposerItem {
        var item = item
        item.state = .uploaded(path: ".context/attachments/\(item.id)/\(item.name)", absolutePath: "/workspace/\(item.name)")
        return item
    }
}

extension SessionSampleTransport {
    func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        let list = request.httpMethod == "POST" ? "branchPullRequests" : "pullRequests"
        guard let answer = SessionSample.chosen?.answers[list] else { throw ShellError.missingFixture }
        return try JSONEncoder().encode(answer)
    }
}
#endif
