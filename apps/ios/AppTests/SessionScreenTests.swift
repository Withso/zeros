import SwiftUI
import Testing
import UIKit
import ZerosCore
@testable import Zeros

/// The whole screen of a chat on a real window.
@MainActor
struct SessionScreenTests {
    /// You tap the message field while the chat is still read. Made again with what is behind it, the field would lose the
    /// keyboard as soon as the messages come.
    @Test(.timeLimit(.minutes(1))) func theFieldKeepsTheKeyboardWhenTheChatIsRead() async throws {
        let sample = try #require(SessionSample.asks("asks-91"))
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let scope = OrganizationStores(key: owner, generation: UUID(),
                                       transport: SessionSampleTransport(sample, base: FixtureTransport()),
                                       cache: GRDBChatCache.inMemory(), isPersonal: false, now: Date.init)
        let organization = try await FixtureTransport().identity(for: owner.account).organizations[0]
        scope.organization = { organization }
        let workspace = owner.workspace(SessionSampleTransport.workspaceID)
        let chat = ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: chat))
        await store.composer.load()
        // A tile opens the field without a tap.
        store.composer.restore("", [SessionAsksRoom.picture])

        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NavigationStack {
            SessionScreen(store: store, scope: scope, showStatus: {}, select: { _ in })
        })
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await sessionWait(10) { Self.fields(in: window).count == 1 }
        let field = try #require(Self.fields(in: window).first)
        #expect(store.transcript.value == nil)
        #expect(field.becomeFirstResponder())
        try await Task.sleep(for: .milliseconds(500))
        #expect(field.isFirstResponder)

        await store.open()
        try await sessionWait(10) { store.transcript.value != nil }
        try await Task.sleep(for: .seconds(1))
        #expect(Self.fields(in: window).map(ObjectIdentifier.init) == [ObjectIdentifier(field)], "The field is the same one")
        #expect(field.isFirstResponder && field.window != nil)
    }

    /// Dispatch the editor's registered Return action through UIKit with the real session picker open.
    @Test func oneReturnChoosesTheProviderCommandWithoutSending() async throws {
        let sample = SessionSample(messages: SessionSample.finished, answers: ["skills.list": ["skills": []]])
        let transport = SessionSampleTransport(sample, base: FixtureTransport())
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: transport,
                                       cache: GRDBChatCache.inMemory(), isPersonal: false, now: Date.init)
        let organization = try await FixtureTransport().identity(for: owner.account).organizations[0]
        scope.organization = { organization }
        let workspace = owner.workspace(SessionSampleTransport.workspaceID)
        let chat = ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)
        await scope.workspaces.openWorkspace(workspace)
        await scope.workspaces.loadSessions(in: workspace)
        await scope.workspaces.loadAgentOptions(workspace)
        let store = try #require(scope.chats.store(for: chat))
        await store.composer.load()
        await store.sender.load()
        let model = SessionModel(store: store, scope: scope)
        model.chat.takeContext(.session(chatID: chat.chatID, update: [
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                ["name": "cost", "kind": "command", "description": "What this chat has used"],
                ["name": "fast", "kind": "command", "description": "Toggle fast mode"]
            ]
        ], agentID: "claude", executionID: "run"), store: store)
        model.fieldFocused = true
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: SessionComposer(model: model))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await sessionWait { window.isKeyWindow && model.field.editor?.isFirstResponder == true && model.field.picking != nil }
        let input = try #require(model.field.editor as? ComposerTextInput)
        let picker = try #require(model.field.picking)
        var expected = ComposerText()
        // Build the prefix with Tab through the same picker. Each subsequent choice gets exactly one plain Return.
        for (name, key) in [("cost", "\t"), ("compact", "\t"), ("fast", "\r"), ("compact", "\r")] {
            input.insertText("/" + name)
            try await sessionWait {
                picker.isOpen && picker.selected?.id == "command:" + name &&
                    input.keyCommands?.contains { $0.input == UIKeyCommand.inputUpArrow } == true
            }
            try #require(window.isKeyWindow && input.window === window && input.isFirstResponder)
            try #require(model.field.editor === input && input.markedTextRange == nil)
            try #require(picker.rows.count == 1 && picker.selected?.id == "command:" + name)
            #expect(input.held.sent == expected.sent + "/" + name)
            #expect(input.selectedRange == NSRange(location: input.held.string.utf16.count, length: 0))
            let commands = (input.keyCommands ?? []).filter { $0.input == key && $0.modifierFlags.isEmpty }
            if key == "\r" { try #require(commands.count == 1) }
            let command = try #require(commands.first { $0.wantsPriorityOverSystemBehavior })
            let action = try #require(command.action)
            #expect(model.canSendMessage)
            let dispatched = UIApplication.shared.sendAction(action, to: nil, from: command, for: nil)
            try #require(dispatched)
            expected = ComposerText(expected.parts + [.pill(ComposerPill(kind: .command, value: name)), .words(" ")])
            #expect(model.composer.text == expected)
            try await sessionWait { !picker.isOpen && input.held == expected }
            #expect(input.selectedRange == NSRange(location: expected.string.utf16.count, length: 0))
            #expect(model.composer.selection == input.selectedRange)
            #expect(input.isFirstResponder && model.canSendMessage)
            #expect(!model.composer.isLeaving && store.sender.queue.entries.isEmpty && store.sender.newest == nil)
            #expect(await transport.lastSentText == nil)
        }
        #expect(input.held.sent == "/cost /compact /fast /compact ")
    }

    private static func fields(in view: UIView) -> [ComposerTextInput] {
        view.subviews.flatMap { [$0 as? ComposerTextInput].compactMap(\.self) + fields(in: $0) }
    }
}
