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

    private static func fields(in view: UIView) -> [ComposerTextInput] {
        view.subviews.flatMap { [$0 as? ComposerTextInput].compactMap(\.self) + fields(in: $0) }
    }
}
