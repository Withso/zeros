import Observation

/// One request owner per exact key. A cancelled transport may still deliver a value.
@MainActor @Observable
final class Resource<Value: Sendable> {
    private(set) var value: Value?
    private(set) var failed = false
    private(set) var loading = false
    @ObservationIgnored private var flight: Task<Void, Never>?
    @ObservationIgnored private var valid = true

    init(retaining value: Value? = nil) { self.value = value }

    func retain(_ snapshot: Value) {
        if valid && !Task.isCancelled { value = snapshot }
    }

    /// Stops showing a value that only an earlier launch's saved copy gave, once the server has answered otherwise.
    /// The read in flight still says how it went.
    func forget() {
        if valid { value = nil }
    }

    func load(_ fetch: @escaping @MainActor () async throws -> Value) async {
        await start(fetch)?.value
    }

    /// A read that starts after this call: one already on its way may have left before what you wait for happened.
    func reload(_ fetch: @escaping @MainActor () async throws -> Value) async {
        if let flight { await flight.value }
        await load(fetch)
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
            }
            guard valid, !Task.isCancelled else { return }
            do {
                let next = try await fetch()
                if valid && !Task.isCancelled { value = next }
            } catch is CancellationError {
            } catch {
                if valid && !Task.isCancelled { failed = true }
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
        loading = false
    }
}
