import Foundation

/// One part of an agent's text, read from its Markdown.
nonisolated enum SessionBlock: Equatable, Sendable {
    struct Item: Equatable, Sendable {
        /// "•", "2.", or nothing where a box stands.
        let marker: String
        /// A task: done or not.
        let checked: Bool?
        /// How deep the list stands in others, from 0.
        let depth: Int
        let blocks: [SessionBlock]
    }

    case text(AttributedString)
    case heading(Int, AttributedString)
    case list([Item])
    case quote([SessionBlock])
    case code(String, language: String?)
    /// The first row is the head.
    case table([[AttributedString]])
    case picture(SessionPicture)
    /// What an agent shows with a tool of Zeros.
    case chart(SessionChart)
    case page(SessionShownPage)
    case divider
}

/// A picture in the chat: from the agent's words, from a step, or one you sent.
nonisolated struct SessionPicture: Identifiable, Equatable, Sendable {
    enum Source: Equatable, Sendable {
        /// Its bytes in base64, or a whole data address.
        case data(String)
        /// A file in the workspace.
        case path(String)
        case web(URL)
    }
    let id: String
    let name: String
    let source: Source
}
