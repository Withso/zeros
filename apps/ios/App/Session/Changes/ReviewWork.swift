import Foundation
import Observation
import ZerosCore

/// Only the open sheet and a restored tile ask for comments, never the chat's timer.
@MainActor @Observable
final class ReviewWork {
    nonisolated struct Page: Sendable {
        let repository: String
        let number: Int
        let inline: CloudGithubReply<CloudReviewThreads>?
        let timeline: CloudGithubReply<[CloudReviewEvent]>?
        let rows: [ReviewRow]
    }

    private struct Read {
        let number: Int
        let page = Resource<Page>()
    }
    private var reads: [String?: Read] = [:]

    func page(_ pull: PullRequestWork) -> Page? {
        guard let read = reads[pull.repository], read.number == pull.number else { return nil }
        return read.page.value
    }

    func read(_ pull: PullRequestWork, transport: any WorkspaceActions) async {
        guard let number = pull.number else {
            reads.removeValue(forKey: pull.repository)?.page.invalidate()
            return
        }
        let key = pull.workspace, repository = pull.repository
        if reads[repository]?.number != number {
            reads[repository]?.page.invalidate()
            reads[repository] = Read(number: number)
        }
        guard let page = reads[repository]?.page else { return }
        let previous = page.value
        await page.load {
            async let threads: Answer<CloudReviewThreads> = Self.ask(transport, key, .inlineReview(number, repository: repository))
            async let events: Answer<[CloudReviewEvent]> = Self.ask(transport, key, .reviews(number, repository: repository))
            let (thread, event) = await (threads, events)
            // Losing access invalidates both cached halves, even if the other request timed out.
            let cached = thread.refused || event.refused ? nil : previous
            let lines = thread.reply ?? cached?.inline
            let history = event.reply ?? cached?.timeline
            guard pull.number == number else { throw CancellationError() }
            guard let authority = lines?.authority ?? history?.authority,
                  case .string(let name) = authority.fields["repository"] else {
                page.forget()
                throw URLError(.badServerResponse)
            }
            let inline = lines?.result.matches(pull.pull) == true ? lines : nil
            let timeline = history?.authority.fields["repository"] == .string(name) ? history : nil
            return await Self.page(name, number, inline, timeline)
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
        } catch {
            return Answer(refused: !NativeAccount.unreachable(error) && !(error is CancellationError))
        }
    }

    @concurrent private nonisolated static func page(_ repository: String, _ number: Int, _ inline: CloudGithubReply<CloudReviewThreads>?,
                                                      _ timeline: CloudGithubReply<[CloudReviewEvent]>?) async -> Page {
        let rows = ReviewComment.all(inline?.result, timeline?.result ?? []).map {
            ReviewRow(comment: $0, reference: $0.reference(repository: repository, number: number))
        }
        return Page(repository: repository, number: number, inline: inline, timeline: timeline, rows: rows)
    }
}
