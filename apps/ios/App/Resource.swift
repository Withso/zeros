import Observation

/// One request owner per exact key. A cancelled transport may still deliver a value.
@MainActor @Observable
final class Resource<Value: Sendable> {
    private(set) var value: Value?
    private(set) var failed = false
    /// The last read that ended brought no value. Unlike `failed` it holds until one does, also while that is read.
    private(set) var missed = false
    private(set) var loading = false
    /// How many reads have ended, with a value or without. A read can begin and end before a view looks at `loading` again,
    /// so one that waits for its end watches this.
    private(set) var ended = 0
    @ObservationIgnored private var flight: Task<Void, Never>?
    @ObservationIgnored private var valid = true
    /// How many reads have ended with a value.
    @ObservationIgnored private var answers = 0

    init(retaining value: Value? = nil) { self.value = value }

    func retain(_ snapshot: Value) {
        if valid && !Task.isCancelled { value = snapshot }
    }

    /// Stops showing a value that only an earlier launch's saved copy gave, once the server has answered otherwise.
    /// The read in flight still says how it went.
    func forget() {
        if valid { value = nil }
    }

    func waitForCurrentRead() async { await flight?.value }

    func load(_ fetch: @escaping @MainActor () async throws -> Value) async {
        await start(fetch)?.value
    }

    /// A read that starts after this call: one already on its way may have left before what you wait for happened.
    func reload(_ fetch: @escaping @MainActor () async throws -> Value) async {
        if let flight { await flight.value }
        await load(fetch)
    }

    /// Takes `answer`, read elsewhere before any read sent from here, only while no read here has ended with a value:
    /// one that has, the one on its way included, was answered after it.
    func settle(_ answer: Value) async {
        if let flight { await flight.value }
        guard answers == 0 else { return }
        await load { answer }
    }

    func start(_ fetch: @escaping @MainActor () async throws -> Value) -> Task<Void, Never>? {
        guard valid, !Task.isCancelled else { return nil }
        if let flight { return flight }
        failed = false
        loading = true
        let task = Task {
            defer {
                flight = nil
                loading = false
                ended += 1
            }
            guard valid, !Task.isCancelled else { return }
            do {
                let next = try await fetch()
                if valid && !Task.isCancelled {
                    value = next
                    missed = false
                    answers += 1
                }
            } catch is CancellationError {
            } catch {
                if valid && !Task.isCancelled { (failed, missed) = (true, true) }
            }
        }
        flight = task
        return task
    }

    func invalidate() {
        valid = false
        flight?.cancel()
        value = nil
        failed = false
        missed = false
        loading = false
    }
}
