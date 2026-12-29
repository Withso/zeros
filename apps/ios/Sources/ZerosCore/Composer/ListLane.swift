import Foundation

/// Where a list stands. A list that is asked for again stays as it is until the new one is there.
public enum ComposerListState<List: Sendable & Equatable>: Sendable, Equatable {
    /// There is nothing to show yet.
    case loading
    case rows(List)
    /// The answer came and holds no rows.
    case empty(List)
    /// There is no answer, and nothing from before to show instead. Asking again is up to you.
    case failed
}

/// One kind of list. It asks one question at a time and remembers only the newest of those asked meanwhile, so typing
/// fast costs two requests and not one for each letter.
actor ListLane<Question: Hashable & Sendable, Answer: Sendable, List: Sendable & Equatable> {
    typealias State = ComposerListState<List>

    private struct Held { let answer: Answer, at: ContinuousClock.Instant? }
    private struct Run { let id: Int, question: Question; var isOutdated = false }
    private struct Shown { let visit: Int, question: Question, continuation: AsyncStream<State>.Continuation }

    /// How long an answer is good without asking again.
    private let freshFor: Duration
    /// How often to ask again while the list is open.
    private let every: Duration?
    private let keepOnFailure: Bool
    private let now: @Sendable () -> ContinuousClock.Instant
    private let sleep: @Sendable (Duration) async throws -> Void
    private let load: @Sendable (Question) async throws -> Answer
    /// Rows or empty.
    private let state: @Sendable (Question, Answer) -> State
    /// What the answers to other questions already say about this one, to show until its own is there.
    private let guess: @Sendable (Question, [Answer]) -> List?

    private var held: [Question: Held] = [:]
    /// The questions in `held`, the newest answer last.
    private var order: [Question] = []
    private var running: Run?
    private var waiting: Question?
    private var shown: Shown?
    private var nextTime: Task<Void, Never>?
    private var visits = 0
    private var runs = 0

    init(freshFor: Duration, every: Duration? = nil, keepOnFailure: Bool = true, now: @escaping @Sendable () -> ContinuousClock.Instant,
         sleep: @escaping @Sendable (Duration) async throws -> Void,
         load: @escaping @Sendable (Question) async throws -> Answer,
         state: @escaping @Sendable (Question, Answer) -> State,
         guess: @escaping @Sendable (Question, [Answer]) -> List? = { _, _ in nil }) {
        self.freshFor = freshFor
        self.every = every
        self.keepOnFailure = keepOnFailure
        self.now = now
        self.sleep = sleep
        self.load = load
        self.state = state
        self.guess = guess
    }

    /// The list for this question, first as it is known now and then with every change, until another one is opened or
    /// nobody reads it any more.
    func open(_ question: Question) -> AsyncStream<State> {
        shown?.continuation.finish()
        let (stream, continuation) = AsyncStream.makeStream(of: State.self, bufferingPolicy: .bufferingNewest(1))
        visits += 1
        continuation.onTermination = { [weak self, visits] _ in Task { await self?.close(visits) } }
        shown = Shown(visit: visits, question: question, continuation: continuation)
        waiting = nil
        nextTime?.cancel()
        tell()
        if let at = held[question]?.at, now() - at < freshFor { askLater() } else { ask(question) }
        return stream
    }

    /// The answers may be wrong now. They stay visible, and only an open list is asked for again.
    func outdate() {
        held = held.mapValues { Held(answer: $0.answer, at: nil) }
        running?.isOutdated = true
        if let shown { ask(shown.question) }
    }

    func forget() {
        shown?.continuation.finish()
        nextTime?.cancel()
        (held, order, running, waiting, shown) = ([:], [], nil, nil, nil)
    }

    private func close(_ visit: Int) {
        guard shown?.visit == visit else { return }
        nextTime?.cancel()
        (waiting, shown) = (nil, nil)
    }

    private func ask(_ question: Question) {
        if let running {
            // The answer on its way is the one wanted, unless something changed after it was asked for.
            waiting = running.question == question && !running.isOutdated ? nil : question
            return
        }
        runs += 1
        running = Run(id: runs, question: question)
        Task { [runs] in finish(runs, try? await load(question)) }
    }

    private func finish(_ id: Int, _ answer: Answer?) {
        guard let run = running, run.id == id else { return }
        running = nil
        if let answer {
            held[run.question] = Held(answer: answer, at: run.isOutdated ? nil : now())
            order.removeAll { $0 == run.question }
            order.append(run.question)
            if order.count > 64 { held[order.removeFirst()] = nil }
        }
        if answer == nil && !keepOnFailure { held[run.question] = nil }
        if shown?.question == run.question { tell(hasFailed: answer == nil) }
        if let next = waiting {
            waiting = nil
            ask(next)
        } else {
            askLater()
        }
    }

    private func askLater() {
        nextTime?.cancel()
        guard let every, let shown else { return }
        nextTime = Task {
            guard (try? await sleep(every)) != nil, !Task.isCancelled, self.shown?.visit == shown.visit else { return }
            ask(shown.question)
        }
    }

    private func tell(hasFailed: Bool = false) {
        guard let shown else { return }
        let known = held[shown.question].map { state(shown.question, $0.answer) }
            ?? guess(shown.question, held.values.map(\.answer)).map(State.rows)
        shown.continuation.yield(known ?? (hasFailed ? .failed : .loading))
    }
}
