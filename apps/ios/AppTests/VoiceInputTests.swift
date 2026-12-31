import Foundation
import SwiftUI
import Testing
import ZerosCore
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

        /// Set to hold the finish until `release()`, as the recognizer does while the last words settle.
        var holdsFinish = false
        var held: CheckedContinuation<Void, Never>?

        func finish() async {
            if holdsFinish { await withCheckedContinuation { held = $0 } }
            if let settlesOnFinish { await onEvent?(.words(settlesOnFinish, isFinal: true)) }
        }

        func release() { held?.resume() }

        func cancel() async {}
    }

    @Test func onlyUnsettledSpeechIsGrayInsideADraft() {
        let speech = ComposerSpeech("And keep our colours but", volatile: "make the",
                                    in: ComposerText("match this layout, please"), at: NSRange(location: 18, length: 0))
        let words = speech.inlineWords
        let runs = Array(words.runs)
        #expect(runs.map { String(words[$0.range].characters) } == [
            "match this layout, and keep our colours but", " make the", " please"
        ])
        #expect(runs.map { $0.foregroundColor } == [ZerosColor.ink, ZerosColor.quiet, ZerosColor.ink])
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

    @Test func leavingWhileTheTickFinishesKeepsTheTicksWords() async {
        let engine = ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.onEvent?(.words("Yes, switch them", isFinal: true))
        engine.holdsFinish = true
        let tick = Task { await voice.finish() }
        while engine.held == nil { await Task.yield() }
        #expect(voice.phase == .finishing)
        // Leaving marks the tick before anything awaits, so the tick sees it however the two resume.
        #expect(voice.leave() == nil)
        #expect(voice.leftWhileFinishing)
        engine.release()
        #expect(await tick.value == "Yes, switch them")
        // The next session sends again.
        await voice.start()
        #expect(!voice.leftWhileFinishing)
    }

    @Test func leavingWhileListeningKeepsTheWords() async {
        let engine = ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.onEvent?(.words("Plan the next change", isFinal: true))
        let leaving = voice.leave()
        #expect(voice.phase == .finishing)
        #expect(await leaving?.value == "Plan the next change")
        #expect(voice.phase == .idle)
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

    @Test func theCrossWhileTheLastWordsSettleDropsThemAndLeavesTheNextSessionAlone() async {
        let engine = ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.onEvent?(.words("Yes, switch them", isFinal: true))
        engine.holdsFinish = true
        let tick = Task { await voice.finish() }
        while engine.held == nil { await Task.yield() }
        voice.cancel()
        await voice.start()
        engine.onEvent?(.words("No, keep them", isFinal: true))
        engine.release()
        #expect(await tick.value.isEmpty)
        #expect(voice.phase == .listening)
        #expect(voice.text == "No, keep them")
    }

    @Test func itStopsByItselfWhenNothingIsHeard() async {
        let voice = VoiceInput(givesUpAfter: .milliseconds(1)) { ScriptedEngine() }
        await voice.start()
        #expect(voice.phase == .listening)
        while voice.problem == nil { await Task.yield() }
        #expect(voice.problem == .nothingHeard)
        #expect(voice.phase == .idle)
    }

    @Test func oneWordIsEnoughToListenOn() async throws {
        let engine = ScriptedEngine()
        let voice = VoiceInput(givesUpAfter: .milliseconds(1)) { engine }
        await voice.start()
        engine.onEvent?(.words("Yes", isFinal: false))
        try await Task.sleep(for: .milliseconds(50))
        #expect(voice.phase == .listening)
        #expect(voice.problem == nil)
        voice.cancel()
        // Without a limit, as in a new workspace's message, it listens on.
        let patient = VoiceInput { engine }
        await patient.start()
        try await Task.sleep(for: .milliseconds(50))
        #expect(patient.phase == .listening)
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
