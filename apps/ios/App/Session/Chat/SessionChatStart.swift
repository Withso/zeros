import SwiftUI
import ZerosCore

/// The top of a chat: when it began, and with which agent and model.
struct SessionChatStart: View {
    let model: SessionModel
    let page: SessionPage
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let began = began
        VStack(spacing: 2) {
            if let time = began.time { Text(verbatim: SessionWhen().dated(time)) }
            if typeSize.isAccessibilitySize {
                names(began)
            } else {
                HStack(spacing: 6) { names(began) }
            }
        }
        .boardFont(14)
        .foregroundStyle(ZerosColor.quiet)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.top, 14).padding(.bottom, 6)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-start")
    }

    @ViewBuilder private func names(_ began: Began) -> some View {
        if let agent = began.agent { Text(verbatim: agent) }
        if began.agent != nil, began.model != nil, !typeSize.isAccessibilitySize {
            // A drawn dot: the glyph's few pixels fail the contrast check at any colour.
            Circle().fill(ZerosColor.quiet).frame(width: 3, height: 3).accessibilityHidden(true)
        }
        if let name = began.model { Text(verbatim: name) }
    }

    private struct Began {
        var time: Date?
        var agent: String?
        var model: String?
    }

    private var began: Began {
        let store = model.store, summary = store.metadata?.fields ?? [:], options = model.agentOptions
        let first = page.items.lazy.compactMap { if case .message(let message) = $0 { message } else { nil } }.first
        // The chat's own words about its agent are of today. The first turn knows what it began with.
        let turn = first.flatMap { page.turns[$0.id] }, agent = turn?.agent ?? store.savedAgent
        let time = summary["createdAt"]?.integer ?? first?.sentAt
        return Began(time: time.map { Date(timeIntervalSince1970: Double($0) / 1000) },
                     agent: SessionNames.agent(agent, saved: summary["agentName"]?.text, in: options),
                     model: SessionNames.model(turn?.model ?? store.lastRun?.model, of: agent, in: options))
    }
}

extension SessionModel {
    /// The agents and models the workspace offers, once they are read.
    var agentOptions: CloudAgentOptions? {
        if case .options(let options) = workspaces.agentOptions(workspace)?.value { options } else { nil }
    }
}
