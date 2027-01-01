import Foundation
import Observation
import ZerosCore

extension PullRequestWork {
    var reviewRevision: ReviewRevision? {
        number.map { ReviewRevision(number: $0, head: pull?.headSha, base: pull?.baseSha, authority: authority,
                                    target: pull?.baseBranch, repository: repository, checkout: changes?.comparison?.checkout(of: repository)) }
    }
}

nonisolated struct ReviewRevision: Equatable, Sendable {
    let number: Int
    let head: String?
    let base: String?
    var authority: CloudGithubAuthority? = nil
    var target: String? = nil
    var repository: String? = nil
    var checkout: SavedChangeCounts.Comparison.Checkout? = nil
}

/// Only the open sheet asks for comments. Checks on the same revision need no extra requests.
@MainActor @Observable
final class ReviewWork {
    nonisolated struct Page: Sendable {
        let repository: String
        let number: Int
        var inline: CloudGithubReply<CloudReviewThreads>?
        let timeline: CloudGithubReply<[CloudReviewEvent]>?
        var rows: [ReviewRow]
        var commits: [CloudPullCommit]?
        var count: Int? {
            guard let commits, inline != nil, timeline != nil else { return nil }
            return rows.count + commits.count
        }
    }

    private struct Read {
        let revision: ReviewRevision
        let page: Resource<Page>
    }
    private var reads: [String?: Read] = [:]

    func failed(_ pull: PullRequestWork) -> Bool { reads[pull.repository]?.page.failed == true }

    func page(_ pull: PullRequestWork) -> Page? {
        guard var page = reads[pull.repository]?.page.value, page.number == pull.number else { return nil }
        guard reads[pull.repository]?.revision.authority == pull.authority else { return nil }
        if reads[pull.repository]?.revision != pull.reviewRevision { page.commits = nil }
        if page.inline?.result.matches(pull.pull) == false || (pull.pull == nil && pull.stage == .checking) {
            page.inline = nil
            page.rows.removeAll { $0.comment.file != nil }
        }
        return page
    }

    func canAdd(_ row: ReviewRow, to pull: PullRequestWork) -> Bool {
        guard let current = page(pull), current.repository == row.reference.repository,
              current.number == row.reference.number, row.revision == pull.reviewRevision, !pull.missed else { return false }
        return current.rows.contains { $0.id == row.id && $0.revision == row.revision && $0.version == row.version }
    }

    func read(_ pull: PullRequestWork, transport: any WorkspaceActions, ifChanged: Bool = false) async {
        guard let revision = pull.reviewRevision else {
            reads.removeValue(forKey: pull.repository)?.page.invalidate()
            return
        }
        let key = pull.workspace, repository = pull.repository, number = revision.number
        if reads[repository]?.revision != revision {
            reads[repository]?.page.invalidate()
            reads[repository] = Read(revision: revision, page: Resource())
        } else if ifChanged { return }
        guard let page = reads[repository]?.page else { return }
        let previous = page.value
        await page.load {
            async let threads: Answer<CloudReviewThreads> = Self.ask(transport, key, .inlineReview(number, repository: repository))
            async let events: Answer<[CloudReviewEvent]> = Self.ask(transport, key, .reviews(number, repository: repository))
            async let commits: Answer<[CloudPullCommit]> = Self.ask(transport, key, .commits(number, repository: repository))
            let (thread, event, changes) = await (threads, events, commits)
            // Losing access invalidates cached activity, even if the other request timed out.
            let cached = thread.refused || event.refused || changes.refused ? nil : previous
            let lines = thread.reply ?? cached?.inline
            let history = event.reply ?? cached?.timeline
            guard pull.reviewRevision == revision else { throw CancellationError() }
            guard let authority = lines?.authority ?? history?.authority ?? changes.reply?.authority,
                  case .string(let name) = authority.fields["repository"], repository == nil || repository == name,
                  revision.authority == nil || revision.authority == authority else {
                page.forget()
                throw URLError(.badServerResponse)
            }
            let inline = lines?.authority == authority && lines?.result.matches(pull.pull) == true ? lines : nil
            let timeline = history?.authority == authority ? history : nil
            let log = changes.reply?.authority == authority ? changes.reply?.result : cached?.commits
            let result = await Self.page(name, revision, inline, timeline, log)
            guard pull.reviewRevision == revision else { throw CancellationError() }
            return result
        }
    }

    private nonisolated struct Answer<T: Decodable & Sendable>: Sendable {
        var reply: CloudGithubReply<T>?
        var refused = false
    }

    private nonisolated static func ask<T>(_ transport: any WorkspaceActions, _ key: ChatCacheKey.Workspace,
                                           _ call: CloudGithubCall) async -> Answer<T> {
        do { return Answer(reply: try await transport.github(key, call)) }
        catch let refusal as CloudRefusal {
            return Answer(refused: refusal.status < 500 && ![408, 429].contains(refusal.status))
        } catch let failure as AuthFailure {
            return Answer(refused: [.refused, .invalidGrant, .signedOut, .clientDisabled].contains(failure))
        } catch { return Answer() }
    }

    @concurrent private nonisolated static func page(_ repository: String, _ revision: ReviewRevision,
                                                      _ inline: CloudGithubReply<CloudReviewThreads>?,
                                                      _ timeline: CloudGithubReply<[CloudReviewEvent]>?,
                                                      _ commits: [CloudPullCommit]?) async -> Page {
        let number = revision.number
        var seen = Set<String>()
        let rows = ReviewComment.all(inline?.result, timeline?.result ?? [], reading: ReviewRow.visibleBody).filter { seen.insert($0.id).inserted }.map {
            ReviewRow(comment: $0, reference: $0.reference(repository: repository, number: number),
                      revision: revision)
        }
        return Page(repository: repository, number: number, inline: inline, timeline: timeline, rows: rows,
                    commits: commits?.filter { seen.insert($0.sha).inserted })
    }
}
