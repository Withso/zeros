import SwiftUI

/// What a chat can run with, for the menus behind "Choose a model" and "Choose an agent".
nonisolated struct SessionOffers: Equatable {
    struct Model: Identifiable, Equatable {
        let id: String
        let name: String
    }

    struct Agent: Identifiable, Equatable {
        let id: String
        let name: String
        let models: [Model]
    }

    var agents: [Agent] = []
}

/// The offers, and what a choice does.
struct SessionModelChoice {
    let offers: SessionOffers
    /// The model you chose, and its agent.
    let choose: (_ model: String, _ agent: String) -> Void
    /// Reads the models once more, when there are none.
    let read: () -> Void

    init(_ desk: SessionDesk, then go: @escaping () -> Void) {
        offers = desk.offers
        choose = { model, agent in
            desk.pick(model, of: agent)
            go()
        }
        read = { desk.readOffers() }
    }
}

/// A card's button that opens Apple's menu with the models, one step deeper by agent when there are several.
struct SessionModelPick: View {
    let title: Text
    let choice: SessionModelChoice
    let id: String

    var body: some View {
        Menu {
            let agents = choice.offers.agents
            if agents.isEmpty {
                Text("Couldn’t load models")
                Button("Try again", action: choice.read)
            } else if agents.count == 1 {
                Section(agents[0].name) { models(of: agents[0]) }
            } else {
                ForEach(agents) { agent in Menu(agent.name) { models(of: agent) } }
            }
        } label: {
            SessionCardButtonLabel(title: title, small: true)
        }
        .menuOrder(.fixed)
        .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(ZerosColor.ink)
        .fixedSize()
        .sessionCardTarget(small: true)
        .accessibilityIdentifier(id)
    }

    private func models(of agent: SessionOffers.Agent) -> some View {
        ForEach(agent.models) { model in Button(model.name) { choice.choose(model.id, agent.id) } }
    }
}
