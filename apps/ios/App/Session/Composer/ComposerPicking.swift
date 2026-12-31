import Foundation
import Observation
import ZerosCore

/// The list above the field while you type something behind "@", "/" or "#": what is in it, which row a real keyboard
/// takes, and what choosing one does.
@MainActor @Observable
final class ComposerPicking {
    nonisolated enum Row: Sendable, Equatable, Identifiable {
        case path(PathMention), command(SlashCommand), pullRequest(RepositoryPullRequest)

        var id: String {
            switch self {
            case .path(let path): path.id
            case .command(let command): command.id
            case .pullRequest(let pullRequest): "#\(pullRequest.number)"
            }
        }
    }

    /// What choosing a row does: the field takes these words, and then the app does the action, if there is one.
    nonisolated struct Choice: Sendable, Equatable {
        let edit: ComposerText.Edit
        var action: SlashChoice.Action?
    }

    private nonisolated enum Known {
        case paths([PathMention]), skills([WorkspaceSkill]), pullRequests([RepositoryPullRequest])
    }

    private(set) var isOpen = false
    private(set) var list = ComposerText.Mention.List.files
    /// The rows from top to bottom, so the best is the last. They stay when the list closes, for it to fade out with.
    private(set) var state = ComposerListState<[Row]>.loading
    /// The row that a real keyboard moved to.
    private var moved: Row.ID?

    private let sleeps: () -> Bool
    var asleep: Bool { list != .pullRequests && sleeps() }

    private let loader: ComposerListLoader
    private let agent: () -> String
    private let live: () -> [SlashCommand]
    private let repository: String?
    @ObservationIgnored private var mention: ComposerText.Mention?
    @ObservationIgnored private var known: Known?
    private var hasFailed = false
    @ObservationIgnored private var resetting: Task<Void, Never>?
    @ObservationIgnored private var reading: Task<Void, Never>?
    /// Register on the shared connection before skills.list can cause a live update to pass us by.
    @ObservationIgnored var listenForCommands: (@MainActor () async -> Task<Void, Never>?)?
    @ObservationIgnored private var listening: Task<Void, Never>?
    /// The words as they were last, and where in them the sign of a list stands that you closed.
    @ObservationIgnored private var words = ""
    @ObservationIgnored private var closed: Int?

    /// `live`: what Claude says it can do in this chat, from `SlashCommand.live`. `repository`: whose pull requests "#"
    /// lists in a workspace of several; nil for its first.
    init(loader: ComposerListLoader, agent: @escaping () -> String, live: @escaping () -> [SlashCommand],
         repository: String?, asleep: @escaping () -> Bool = { false }) {
        sleeps = asleep
        self.loader = loader
        self.agent = agent
        self.live = live
        self.repository = repository
    }

    deinit {
        reading?.cancel()
        listening?.cancel()
    }

    var rows: [Row] { if case .rows(let rows) = state { rows } else { [] } }

    var skillsFailed: Bool { isOpen && list == .commands && hasFailed && !asleep }

    func refreshCommands() {
        if isOpen && list == .commands { update() }
    }

    /// The row that Return takes: the best one, until the arrow keys choose another.
    var selected: Row? { rows.last { $0.id == moved } ?? rows.last }

    // MARK: What you do

    /// The words or the cursor changed.
    func follow(_ text: ComposerText, cursor: Int) {
        closed = closed.flatMap { Self.place(of: $0, in: words, after: text.string) }
        words = text.string
        guard let now = text.mention(at: cursor), now.range.location != closed else { return end() }
        guard now != mention else { return }
        let isOther = mention?.list != now.list
        if isOther {
            end()
            list = now.list
        }
        mention = now
        moved = nil
        // The workspace searches its files itself; the others are here as a whole.
        if isOther || list == .files { read(now) } else if isOpen { update() }
    }

    /// Up is -1, down is 1, and behind the last row comes the first.
    func move(_ step: Int) {
        let rows = rows
        guard let id = selected?.id, let index = rows.firstIndex(where: { $0.id == id }) else { return }
        moved = rows[(index + step + rows.count) % rows.count].id
    }

    /// Escape, or a tap beside the list. It stays closed until you type its sign again.
    func close() {
        guard let mention else { return }
        closed = mention.range.location
        end()
    }

    func retry(workspaceChanged: Bool = false) {
        if sleeps() {
            // Finish opening any old stream before forgetting it. A quick wake waits for both.
            let pending = list == .pullRequests ? nil : reading
            pending?.cancel()
            resetting = Task { [resetting, loader] in
                await resetting?.value
                await pending?.value
                await loader.forgetWorkspace()
            }
        }
        if workspaceChanged && list == .pullRequests { return }
        guard let mention else { return }
        if workspaceChanged || !skillsFailed || rows.isEmpty { known = nil }
        hasFailed = false
        update()
        read(mention)
    }

    /// Nil when the list has closed meanwhile.
    func choose(_ row: Row, in text: ComposerText) -> Choice? {
        guard let mention, rows.contains(row) else { return nil }
        let pill: ComposerPill
        switch row {
        case .path(let path): pill = path.pill
        case .pullRequest(let pullRequest): pill = pullRequest.pill
        case .command(let command):
            switch SlashCommands.choice(command, agent: agent()) {
            case .pill(let named): pill = named
            // Only Send may clear a chat or pass compact and fast through to the provider.
            case .action(let action) where action.waitsForSend || action == .fast:
                pill = ComposerPill(kind: .command, value: command.name)
            case .action(let action):
                return Choice(edit: text.replacing(mention.range, with: ComposerText()), action: action)
            }
        }
        return Choice(edit: text.replacing(mention.range, with: pill))
    }

    /// The + menu's way into a list, as if you had typed its sign at the cursor. It opens the list too, because a sign
    /// that stands there already leaves the words as they are.
    func start(_ list: ComposerText.Mention.List, in text: ComposerText, cursor: Int) -> ComposerText.Edit {
        func opens(_ edit: ComposerText.Edit) -> Bool { edit.text.mention(at: edit.cursor)?.list == list }
        func typing(_ sign: String) -> ComposerText.Edit {
            text.replacing(NSRange(location: cursor, length: 0), with: ComposerText(sign))
        }
        var edit = ComposerText.Edit(text: text, cursor: cursor)
        if !opens(edit) { edit = typing(list.sign) }
        // Behind a letter the sign is a letter too.
        if !opens(edit) { edit = typing(" " + list.sign) }
        closed = nil
        follow(edit.text, cursor: edit.cursor)
        return edit
    }

    // MARK: What is in it

    private func end() {
        reading?.cancel()
        listening?.cancel()
        listening = nil
        mention = nil
        isOpen = false
    }

    private func read(_ mention: ComposerText.Mention) {
        let before = reading
        before?.cancel()
        listening?.cancel()
        listening = nil
        if asleep {
            known = list == .files ? .paths([]) : .skills([])
            hasFailed = false
            update()
            isOpen = true
            return
        }
        reading = Task { [weak self, loader, resetting, repository, agent = agent()] in
            // Opening a list ends the one that was open, so that one has to be gone first.
            await before?.value
            await resetting?.value
            guard !Task.isCancelled else { return }
            switch mention.list {
            case .files:
                for await answer in await loader.files(mention.query) { self?.take(answer, as: Known.paths) }
            case .commands:
                let listener = await self?.listenForCommands?()
                guard !Task.isCancelled, self != nil else {
                    listener?.cancel()
                    return
                }
                self?.listening = listener
                for await answer in await loader.skills(agent: agent) { self?.take(answer, as: Known.skills) }
            case .pullRequests:
                for await answer in await loader.pullRequests(repository: repository) {
                    self?.take(answer, as: Known.pullRequests)
                }
            }
        }
    }

    private func take<Item>(_ answer: ComposerListState<[Item]>, as known: ([Item]) -> Known) {
        guard !Task.isCancelled else { return }
        switch answer {
        // What is there stays until there is something else.
        case .loading where isOpen: return
        case .loading: self.known = nil
        case .rows(let items), .empty(let items): self.known = known(items)
        // The agent's own commands are there without the workspace.
        case .failed: self.known = known([])
        }
        hasFailed = answer == .failed
        update()
        // Only now, so that a list the phone already knows doesn't open with the resting lines.
        isOpen = true
    }

    private func update() {
        let rows = found()
        state = switch known {
        case _ where !rows.isEmpty: .rows(rows)
        case nil: .loading
        case .some: hasFailed ? .failed : .empty([])
        }
    }

    private func found() -> [Row] {
        let query = mention?.query ?? ""
        switch known {
        case .paths(let paths):
            return paths.reversed().map(Row.path)
        case .skills(let skills):
            let all = SlashCommands.list(agent: agent(), skills: skills, live: live())
            return SlashCommands.search(all, query, limit: all.count).reversed().map(Row.command)
        case .pullRequests(let pullRequests):
            // The newest come last already. The ones still open go below those that are done.
            let found = RepositoryPullRequests.search(pullRequests, query)
            return (found.filter { !$0.state.isOpen } + found.filter(\.state.isOpen)).map(Row.pullRequest)
        case nil:
            return []
        }
    }

    /// Where a sign stands after the words around it changed. Nil when it was taken away.
    private static func place(of sign: Int, in old: String, after new: String) -> Int? {
        let old = Array(old.utf16), new = Array(new.utf16)
        if new.starts(with: old[...sign]) { return sign }
        let rest = old[sign...]
        return new.count >= rest.count && new.suffix(rest.count).elementsEqual(rest) ? new.count - rest.count : nil
    }
}

private extension ComposerText.Mention.List {
    var sign: String {
        switch self {
        case .files: "@"
        case .commands: "/"
        case .pullRequests: "#"
        }
    }
}

private extension RepositoryPullRequest.State {
    var isOpen: Bool { self == .open || self == .draft }
}
