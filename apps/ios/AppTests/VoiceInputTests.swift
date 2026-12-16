import Foundation
import Testing
@testable import Zeros

/// Dictation in the composer: settled words stay, the live guess is replaced, and the tick returns all of it.
@MainActor
struct VoiceInputTests {
    private nonisolated final class ScriptedEngine: VoiceEngine, @unchecked Sendable {
        var onEvent: (@MainActor @Sendable (VoiceEvent) -> Void)?
        var refusal: VoiceProblemKind?
        /// What the recognizer settles once listening stops.
        var settlesOnFinish: String?

        func start(_ onEvent: @escaping @MainActor @Sendable (VoiceEvent) -> Void) async throws {
            if let refusal { throw VoiceProblem(problem: refusal) }
            self.onEvent = onEvent
        }

        func finish() async {
            if let settlesOnFinish { await onEvent?(.words(settlesOnFinish, isFinal: true)) }
        }

        func cancel() async {}
    }

    @Test func settledWordsStayAndTheGuessAfterThemIsReplaced() async {
        let engine = ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        #expect(voice.phase == .listening)
        #expect(voice.startedAt != nil)
        engine.onEvent?(.words("Yes, switch", isFinal: false))
        #expect(voice.text == "Yes, switch")
        engine.onEvent?(.words("Yes, switch them,", isFinal: true))
        engine.onEvent?(.words("and make", isFinal: false))
        #expect(voice.settled == "Yes, switch them,")
        #expect(voice.volatile == "and make")
        #expect(voice.text == "Yes, switch them, and make")
        engine.settlesOnFinish = "and make the timing match"
        #expect(await voice.finish() == "Yes, switch them, and make the timing match")
        #expect(voice.phase == .idle)
        #expect(voice.text.isEmpty)
    }

    @Test func aRefusedMicrophoneSaysSoAndLeavesTheComposer() async {
        let engine = ScriptedEngine()
        engine.refusal = .microphone
        let voice = VoiceInput { engine }
        await voice.start()
        #expect(voice.phase == .idle)
        #expect(voice.problem == .microphone)
        voice.dismissProblem()
        #expect(voice.problem == nil)
    }

    @Test func theCrossDropsTheWordsAndIgnoresLateOnes() async {
        let engine = ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.onEvent?(.words("Yes", isFinal: true))
        voice.cancel()
        #expect(voice.phase == .idle)
        engine.onEvent?(.words("switch them", isFinal: true))
        #expect(voice.text.isEmpty)
        // A new session starts clean.
        await voice.start()
        #expect(voice.text.isEmpty)
        #expect(voice.phase == .listening)
    }

    @Test func loudnessKeepsTheNewestReadings() async {
        let engine = ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.onEvent?(.level(0.5))
        engine.onEvent?(.level(0.25))
        #expect(voice.levels.count == VoiceInput.bars)
        #expect(Array(voice.levels.suffix(2)) == [0.5, 0.25])
    }

    @Test func joiningAndLoudness() {
        #expect(VoiceText.join("", " yes ") == "yes")
        #expect(VoiceText.join("Yes,", "") == "Yes,")
        #expect(VoiceText.join("Yes, ", " switch") == "Yes, switch")
        let silence = [Float](repeating: 0, count: 64)
        let loud = [Float](repeating: 1, count: 64)
        #expect(silence.withUnsafeBufferPointer(VoiceText.level) == 0)
        #expect(loud.withUnsafeBufferPointer(VoiceText.level) == 1)
        #expect([Float]().withUnsafeBufferPointer(VoiceText.level) == 0)
    }
}
