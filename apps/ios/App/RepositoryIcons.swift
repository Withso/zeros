import Foundation
import Observation
import ZerosCore

/// The icon an owner or admin set for a repository on the Mac, for everyone in the organization.
nonisolated enum RepositoryIconChoice: Codable, Equatable, Sendable {
    /// One of the Mac picker's icons, by the picker's name.
    case symbol(String)
    case emoji(String)
    /// Nil when the phone can't draw it: the tile shows the letter then, as on the Mac.
    case picture(RepositoryPicture?)
}

/// The organization's icons, by `owner/name` in lowercase. A kind this version doesn't know is left out.
nonisolated struct RepositoryIconList: Decodable, Sendable {
    let icons: [String: RepositoryIconChoice]

    init(icons: [String: RepositoryIconChoice]) { self.icons = icons }

    init(from decoder: any Decoder) throws {
        let rows = try decoder.container(keyedBy: Key.self).decode([Row].self, forKey: .icons)
        icons = Dictionary(rows.compactMap { row in row.icon.map { (row.repository.lowercased(), $0) } }) { $1 }
    }

    private enum Key: CodingKey { case icons }

    private struct Row: Decodable {
        let repository: String
        let icon: RepositoryIconChoice?

        private enum Key: CodingKey { case repository, icon }
        private struct Icon: Decodable { let kind: String, value: String?, dataUrl: String? }

        init(from decoder: any Decoder) throws {
            let row = try decoder.container(keyedBy: Key.self)
            repository = try row.decode(String.self, forKey: .repository)
            let sent = try? row.decode(Icon.self, forKey: .icon)
            icon = switch (sent?.kind, sent?.value, sent?.dataUrl) {
            case ("lucide", let name?, _): .symbol(name)
            case ("emoji", let emoji?, _): .emoji(emoji)
            case ("upload", _, let url?): .picture(Self.bytes(url).flatMap { RepositoryPicture($0) })
            default: nil
            }
        }

        private static func bytes(_ url: String) -> Data? {
            for kind in ["png", "jpeg"] {
                let prefix = "data:image/\(kind);base64,"
                if url.hasPrefix(prefix) { return Data(base64Encoded: String(url.dropFirst(prefix.count))) }
            }
            return nil
        }
    }
}

protocol RepositoryIconReads: Actor {
    /// The icons the organization set for everyone.
    func repositoryIcons(_ owner: OrganizationKey) async throws -> RepositoryIconList
    /// The picture GitHub shows for an account; nil when it has none.
    func accountPicture(_ account: String) async throws -> RepositoryPicture?
}

/// What the phone keeps of an organization's repository icons.
nonisolated struct SavedRepositoryIcons: Codable, Equatable, Sendable {
    /// Nil until the server first answered.
    var chosen: [String: RepositoryIconChoice]?
    /// By the GitHub account's name in lowercase.
    var accounts: [String: Account] = [:]

    struct Account: Codable, Equatable, Sendable {
        /// Nil when GitHub has none to show.
        var picture: RepositoryPicture?
        let readAt: Date
    }

    /// The accounts looked at longest ago go first.
    mutating func trim(to most: Int = 200) {
        guard accounts.count > most else { return }
        for (name, _) in accounts.sorted(by: { $0.value.readAt < $1.value.readAt }).prefix(accounts.count - most) {
            accounts[name] = nil
        }
    }
}

/// The icons beside repository names, picked as the Mac does: the one the organization set for everyone, else the
/// picture of the GitHub account the repository belongs to, else its letter. They show at once from what an earlier
/// launch saved.
@MainActor @Observable
final class RepositoryIcons {
    enum Icon: Equatable {
        /// A symbol in the asset catalog.
        case symbol(String)
        case emoji(String)
        case picture(RepositoryPicture)
    }

    private var saved = SavedRepositoryIcons()
    @ObservationIgnored private let owner: OrganizationKey
    @ObservationIgnored private let transport: any RepositoryIconReads
    @ObservationIgnored private let copy: SavedCopy?
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let saves = SerialSaves()
    @ObservationIgnored private var restoring: Task<Void, Never>?
    @ObservationIgnored private var reading: Task<Void, Never>?
    /// The organization's icons are read again from then on.
    @ObservationIgnored private var due = Date.distantPast
    @ObservationIgnored private var failed = false
    /// The repositories on screen in this launch.
    @ObservationIgnored private var shown: Set<String> = []
    /// Accounts whose picture is on its way, and when one that didn't come is asked for again.
    @ObservationIgnored private var asking: Set<String> = []
    @ObservationIgnored private var retries: [String: Date] = [:]
    @ObservationIgnored private var valid = true

    /// The Mac picker's icons (`REPOSITORY_ICONS`) by its names, three of which Lucide has renamed since.
    nonisolated private static let symbols = [
        "folder", "app-window", "terminal", "package", "database", "server", "cloud", "rocket", "sparkles",
        "wand-sparkles", "atom", "bug", "wrench", "zap", "shield", "brain", "lightbulb", "box", "book-open",
        "palette", "chart-no-axes-combined", "briefcase-business", "circle-dollar-sign", "house", "heart", "leaf",
        "bird", "chef-hat", "coffee", "compass", "crown", "gem"
    ].reduce(into: ["code-2": "lucide-code-xml", "globe-2": "lucide-earth", "layers-3": "lucide-layers"]) {
        $0[$1] = "lucide-" + $1
    }

    private static let hour: TimeInterval = 3600
    /// As long as the Mac waits after a read that failed.
    private static let pause: TimeInterval = 300

    init(owner: OrganizationKey, transport: any RepositoryIconReads, copy: SavedCopy? = nil,
         now: @escaping () -> Date = Date.init) {
        self.owner = owner
        self.transport = transport
        self.copy = copy
        self.now = now
        guard let copy else { return }
        restoring = Task { [weak self] in
            let kept = await copy.icons()
            guard let self, self.valid, let kept else { return }
            self.saved = kept
        }
    }

    /// Nil shows the letter.
    func icon(of repository: String) -> Icon? {
        if showsAccount(repository) {
            return Self.account(of: repository).flatMap { saved.accounts[$0]?.picture }.map(Icon.picture)
        }
        return switch saved.chosen?[repository.lowercased()] {
        case .symbol(let name): Self.symbols[name].map(Icon.symbol)
        case .emoji(let emoji): .emoji(emoji)
        case .picture(let picture): picture.map(Icon.picture)
        case nil: nil
        }
    }

    /// Nothing is set for everyone, or an icon this version doesn't have.
    private func showsAccount(_ repository: String) -> Bool {
        switch saved.chosen?[repository.lowercased()] {
        case nil: true
        case .symbol(let name): Self.symbols[name] == nil
        case .emoji, .picture: false
        }
    }

    /// A repository came on screen: the picture of its account is read if nothing else is there for it, once a day.
    func look(for repository: String) async {
        shown.insert(repository)
        await restoring?.value
        // An icon set for everyone needs no question to GitHub.
        if saved.chosen == nil { await refresh() }
        await readAccount(of: repository)
    }

    /// Reads the organization's icons again after an hour, or at once when you ask for it.
    func refresh(asked: Bool = false) async {
        await restoring?.value
        if let reading { return await reading.value }
        guard valid, asked || now() >= due else { return }
        let read = Task {
            defer { reading = nil }
            do {
                let list = try await transport.repositoryIcons(owner)
                guard valid else { return }
                due = now().addingTimeInterval(Self.hour)
                failed = false
                guard saved.chosen != list.icons else { return }
                saved.chosen = list.icons
                save()
            } catch {
                due = now().addingTimeInterval(Self.pause)
                failed = true
            }
        }
        reading = read
        await read.value
        if asked { retries = [:] }
        for repository in shown { Task { await readAccount(of: repository) } }
    }

    /// The server or the network answers again: what couldn't be read is asked for again.
    func reconnected() async {
        if failed || !retries.isEmpty { await refresh(asked: true) }
    }

    func invalidate() { valid = false }

    /// Finishes once what was read so far is saved for the next launch.
    func settled() async { await saves.settled() }

    private func readAccount(of repository: String) async {
        guard valid, showsAccount(repository), let account = Self.account(of: repository), !asking.contains(account),
              now() >= retries[account] ?? .distantPast,
              now().timeIntervalSince(saved.accounts[account]?.readAt ?? .distantPast) >= 24 * Self.hour else { return }
        asking.insert(account)
        defer { asking.remove(account) }
        do {
            // In a task of its own: the row that asks can leave the screen, and others wait for the same picture.
            let picture = try await Task { [transport] in try await transport.accountPicture(account) }.value
            guard valid else { return }
            retries[account] = nil
            saved.accounts[account] = .init(picture: picture, readAt: now())
            saved.trim()
            save()
        } catch {
            retries[account] = now().addingTimeInterval(Self.pause)
        }
    }

    private func save() {
        guard let copy else { return }
        let kept = saved, at = now()
        saves.enqueue { await copy.save(kept, at: at) }
    }

    /// The GitHub account in `owner/name`, in lowercase; nil for a name GitHub doesn't allow.
    nonisolated static func account(of repository: String) -> String? {
        guard let account = repository.split(separator: "/", omittingEmptySubsequences: false).first,
              account.count <= 100, account.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9_-]*/#) != nil else { return nil }
        return account.lowercased()
    }
}
