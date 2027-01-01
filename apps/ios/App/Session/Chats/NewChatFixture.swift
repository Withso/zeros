#if DEBUG
import SwiftUI
import ZerosCore

/// One account follower for the example organization, already following when the chat menu opens.
@MainActor final class NewChatFixtureStream {
    private var follower = AccountStreamFollower()
    private var event = 0

    static func enter(_ model: SessionModel) {
        let arguments = ProcessInfo.processInfo.arguments
        guard model.store.transport is FixtureTransport, arguments.contains("-fixture-account"),
              arguments.contains("-fixture-new-chat-working") || arguments.contains("-fixture-new-chat-access"),
              model.workspace.workspaceID == FixtureTransport.writableID, model.scope.newChatStream == nil else { return }
        let stream = NewChatFixtureStream()
        model.scope.newChatStream = stream
        model.scope.chats.provesLive = { [weak stream] in stream?.follower.provesLive(of: $0) ?? false }
        _ = stream.follower.follow(model.workspaces.followTargets(open: model.workspace), now: Date())
        stream.connect(model)
    }

    private func connect(_ model: SessionModel) {
        let id = model.workspace.workspaceID.lowercased()
        follower.opened()
        let effects = receive(#"{"type":"ready","state":"live","features":["live-v1"]}"#, model)
        for case .send(let json) in effects {
            guard let frame = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
                  frame["type"] as? String == "subscribe", frame["live"] as? Bool == true,
                  let workspaces = frame["workspaces"] as? [String], workspaces.contains(id),
                  let request = frame["id"] as? String else { continue }
            receive(#"""
                {"type":"subscribed","id":"\#(request)","more":false,"refused":[],"workspaces":[{"workspaceId":"\#(id)",
                 "history":true,"receipts":true,"chats":[{"chatId":"chat-1","revision":1,"queueRevision":0,
                 "live":{"revision":1,"state":"working"}}]}]}
                """#, model)
        }
    }

    @discardableResult private func receive(_ json: String, _ model: SessionModel) -> [AccountStreamEffect] {
        guard let frame = try? AccountStreamServerFrame.parse(Data(json.utf8)) else { return [] }
        let effects = follower.receive(frame, now: Date())
        for effect in effects { model.scope.apply(effect, visibleChat: model.store) }
        model.scope.apply(.coverageChanged, visibleChat: model.store)
        return effects
    }

    func advance(_ model: SessionModel) async {
        event += 1
        switch event {
        case 1:
            follower.opened()
            model.scope.apply(.live([:]), visibleChat: model.store)
            model.scope.apply(.coverageChanged, visibleChat: model.store)
        case 2:
            connect(model)
        case 3:
            let id = model.workspace.workspaceID
            receive(#"{"type":"live","workspaceId":"\#(id)","chatId":"chat-1","revision":2,"state":"idle"}"#, model)
            receive(#"{"type":"live","workspaceId":"\#(id)","chatId":"chat-1","revision":1,"state":"working"}"#, model)
        default:
            guard let transport = model.store.transport as? FixtureTransport else { return }
            await transport.useListExample("viewer")
            await model.workspaces.refresh(model.workspace)
        }
    }
}

struct NewChatFixture: View {
    let model: SessionModel

    var body: some View {
        if let stream = model.scope.newChatStream, ProcessInfo.processInfo.arguments.contains("-fixture-new-chat-access") {
            Button {
                Task { await stream.advance(model) }
            } label: { Color.clear.frame(width: 44, height: 44).contentShape(.rect) }
            .buttonStyle(.plain)
            .accessibilityIdentifier("new-chat-event")
            .padding(.top, 80)
        }
    }
}
#endif
