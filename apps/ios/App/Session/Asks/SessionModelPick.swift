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

    /// Without the model that can't run now, unless it is the only one.
    func without(_ model: String?) -> SessionOffers {
        let left = agents.map { agent in Agent(id: agent.id, name: agent.name, models: agent.models.filter { $0.name != model }) }
            .filter { !$0.models.isEmpty }
        return left.isEmpty ? self : SessionOffers(agents: left)
    }
}

/// The offers, and what a choice does.
struct SessionModelChoice {
    let offers: SessionOffers
    /// The model you chose, and its agent.
    let choose: (_ model: String, _ agent: String) -> Void
    /// Reads the models once more, when there are none.
    let read: () -> Void

    var startsChat = false

    init(offers: SessionOffers, startsChat: Bool, choose: @escaping (String, String) -> Void, read: @escaping () -> Void) {
        self.offers = offers
        self.startsChat = startsChat
        self.choose = choose
        self.read = read
    }

    /// `missing`: the name of the model that can't run now.
    init(_ desk: SessionDesk, without missing: String? = nil, then go: @escaping () -> Void) {
        offers = desk.offers.without(missing)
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
            if choice.startsChat { Text("Starts a new chat") }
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
        .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(ZerosColor.quietButton)
        .fixedSize()
        .sessionCardTarget(small: true)
        .accessibilityIdentifier(id)
    }

    private func models(of agent: SessionOffers.Agent) -> some View {
        ForEach(agent.models) { model in Button(model.name) { choice.choose(model.id, agent.id) } }
    }
}
