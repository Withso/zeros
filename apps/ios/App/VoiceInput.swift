import AVFoundation
import Observation
import Speech
import SwiftUI

/// Dictation into the composer, as on the board: the words show live above the bar while you speak; the tick sends
/// them, the cross drops them. Speech is transcribed on the iPhone by SpeechAnalyzer.
@Observable final class VoiceInput {
    enum Phase: Equatable { case idle, starting, listening, finishing }

    static let bars = 28

    private(set) var phase: Phase = .idle
    private(set) var problem: VoiceProblemKind?
    /// Words the recognizer won't change any more, then its current guess at the words after them.
    private(set) var settled = ""
    private(set) var volatile = ""
    /// The newest loudness readings, 0...1, oldest first.
    private(set) var levels = [Float](repeating: 0, count: VoiceInput.bars)
    private(set) var startedAt: Date?
    private var engine: (any VoiceEngine)?
    private let makeEngine: @MainActor () -> any VoiceEngine
    private let silence: Duration?
    /// Counts sessions, so an event from one that ended is never applied to the next.
    private var session = 0

    /// `silence`: how long it listens without a word before it stops by itself. Nil listens on.
    init(givesUpAfter silence: Duration? = nil,
         engine makeEngine: @escaping @MainActor () -> any VoiceEngine = VoiceInput.defaultEngine) {
        self.silence = silence
        self.makeEngine = makeEngine
    }

    var active: Bool { phase != .idle }

    /// Set when the screen went away while the tick was finishing: the tick then keeps its words in the draft
    /// instead of sending them.
    private(set) var leftWhileFinishing = false

    /// The screen is going away. Call it as the screen goes, before anything is awaited, so a finish the tick already
    /// began sees it before it can resume. Words still being heard are finished and come back from the task; a start
    /// is called off; a finish the tick already began is left to it (finishing twice would cancel and lose the words)
    /// and keeps its words in the draft.
    func leave() -> Task<String, Never>? {
        switch phase {
        case .listening:
            guard let engine = beginFinishing() else { return nil }
            return Task { await self.endFinishing(engine) }
        case .starting: cancel()
        case .finishing: leftWhileFinishing = true
        case .idle: break
        }
        return nil
    }

    var text: String { VoiceText.join(settled, volatile) }

    func start() async {
        guard phase == .idle else { return }
        session += 1
        let current = session
        leftWhileFinishing = false
        problem = nil
        settled = ""
        volatile = ""
        levels = [Float](repeating: 0, count: Self.bars)
        phase = .starting
        let engine = makeEngine()
        self.engine = engine
        do {
            try await engine.start { [weak self] event in self?.apply(event, session: current) }
            // The cross while it was getting ready: stop what the engine set up after that.
            guard session == current, phase == .starting else {
                await engine.cancel()
                return
            }
            phase = .listening
            startedAt = .now
            giveUpWhenSilent()
        } catch {
            guard session == current else { return }
            await engine.cancel()
            reset()
            problem = (error as? VoiceProblem)?.problem ?? .failed
        }
    }

    private func giveUpWhenSilent() {
        guard let silence else { return }
        let current = session
        Task { [weak self] in
            try? await Task.sleep(for: silence)
            guard let self, session == current, phase == .listening, text.isEmpty else { return }
            cancel()
            problem = .nothingHeard
        }
    }

    /// Ends listening once the last guess has settled, and returns every word heard.
    func finish() async -> String {
        guard let engine = beginFinishing() else { return "" }
        return await endFinishing(engine)
    }

    private func beginFinishing() -> (any VoiceEngine)? {
        guard phase == .listening, let engine else {
            cancel()
            return nil
        }
        phase = .finishing
        return engine
    }

    private func endFinishing(_ engine: any VoiceEngine) async -> String {
        let current = session
        await engine.finish()
        // The cross while the last words settled. Someone may be speaking again already.
        guard session == current else { return "" }
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        reset()
        return words
    }

    /// Drops what was heard.
    func cancel() {
        if let engine { Task { await engine.cancel() } }
        reset()
    }

    func dismissProblem() { problem = nil }

    private func reset() {
        session += 1
        engine = nil
        phase = .idle
        startedAt = nil
        settled = ""
        volatile = ""
    }

    private func apply(_ event: VoiceEvent, session current: Int) {
        guard current == session, phase != .idle else { return }
        switch event {
        case let .words(text, isFinal):
            if isFinal {
                settled = VoiceText.join(settled, text)
                volatile = ""
            } else {
                volatile = text
            }
        case .level(let level):
            levels.removeFirst()
            levels.append(level)
        }
    }

    static func defaultEngine() -> any VoiceEngine {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-fixture-voice") { return FixtureVoiceEngine() }
        #endif
        return SpeechEngine()
    }
}

nonisolated enum VoiceText {
    /// Two runs of words with exactly one space between them.
    static func join(_ first: String, _ second: String) -> String {
        let a = first.trimmingCharacters(in: .whitespaces), b = second.trimmingCharacters(in: .whitespaces)
        if a.isEmpty { return b }
        if b.isEmpty { return a }
        return a + " " + b
    }

    /// Loudness of one buffer's samples on a 0...1 scale, from -50 dB (silence) to 0 dB.
    static func level(_ samples: UnsafeBufferPointer<Float>) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sum: Float = 0
        for sample in samples { sum += sample * sample }
        let rms = (sum / Float(samples.count)).squareRoot()
        let decibels = 20 * log10(max(rms, 0.000_01))
        return min(1, max(0, (decibels + 50) / 50))
    }
}

nonisolated enum VoiceEvent: Sendable {
    case words(String, isFinal: Bool)
    case level(Float)
}

nonisolated enum VoiceProblemKind: Sendable, Equatable {
    case microphone, speech, language, failed
    /// Only where it gives up by itself: not a word for that long.
    case nothingHeard
}

nonisolated struct VoiceProblem: Error {
    let problem: VoiceProblemKind
}

nonisolated protocol VoiceEngine: AnyObject, Sendable {
    func start(_ onEvent: @escaping @MainActor @Sendable (VoiceEvent) -> Void) async throws
    /// Stops listening and returns once the last words have been reported.
    func finish() async
    func cancel() async
}

/// The microphone through AVAudioEngine into SpeechAnalyzer. One instance listens once. Its methods are called one
/// after another from the composer; only the audio tap runs on its own thread, through `BufferFeed`.
nonisolated final class SpeechEngine: VoiceEngine, @unchecked Sendable {
    private let audio = AVAudioEngine()
    private var analyzer: SpeechAnalyzer?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var results: Task<Void, Never>?
    private var tapped = false

    func start(_ onEvent: @escaping @MainActor @Sendable (VoiceEvent) -> Void) async throws {
        guard await AVAudioApplication.requestRecordPermission() else { throw VoiceProblem(problem: .microphone) }
        guard await Self.speechAuthorized() else { throw VoiceProblem(problem: .speech) }

        let module: any SpeechModule
        if let locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current) {
            let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
            module = transcriber
            results = Task {
                do {
                    for try await result in transcriber.results {
                        await onEvent(.words(String(result.text.characters), isFinal: result.isFinal))
                    }
                } catch {}
            }
        } else if let locale = await DictationTranscriber.supportedLocale(equivalentTo: .current) {
            let transcriber = DictationTranscriber(locale: locale, preset: .progressiveShortDictation)
            module = transcriber
            results = Task {
                do {
                    for try await result in transcriber.results {
                        await onEvent(.words(String(result.text.characters), isFinal: result.isFinal))
                    }
                } catch {}
            }
        } else {
            throw VoiceProblem(problem: .language)
        }

        if let installation = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
            try await installation.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
            throw VoiceProblem(problem: .language)
        }
        let analyzer = SpeechAnalyzer(modules: [module])
        self.analyzer = analyzer
        let (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
        self.input = input
        try await analyzer.start(inputSequence: stream)

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        let node = audio.inputNode
        let hardware = node.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, hardware.channelCount > 0,
              let converter = AVAudioConverter(from: hardware, to: format) else { throw VoiceProblem(problem: .failed) }
        let feed = BufferFeed(converter: converter, format: format, input: input, onEvent: onEvent)
        node.installTap(onBus: 0, bufferSize: 2048, format: hardware) { buffer, _ in feed.take(buffer) }
        tapped = true
        audio.prepare()
        try audio.start()
    }

    func finish() async {
        stopAudio()
        input?.finish()
        try? await analyzer?.finalizeAndFinishThroughEndOfInput()
        await results?.value
        Self.releaseSession()
    }

    func cancel() async {
        stopAudio()
        input?.finish()
        results?.cancel()
        await analyzer?.cancelAndFinishNow()
        Self.releaseSession()
    }

    private func stopAudio() {
        audio.stop()
        if tapped { audio.inputNode.removeTap(onBus: 0) }
        tapped = false
    }

    private static func releaseSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private static func speechAuthorized() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined:
            return await withCheckedContinuation { done in
                SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0 == .authorized) }
            }
        default: return false
        }
    }
}

/// Runs on the audio thread: converts each microphone buffer to the analyzer's format and reports its loudness.
private nonisolated final class BufferFeed: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let format: AVAudioFormat
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let onEvent: @MainActor @Sendable (VoiceEvent) -> Void

    init(converter: AVAudioConverter, format: AVAudioFormat, input: AsyncStream<AnalyzerInput>.Continuation,
         onEvent: @escaping @MainActor @Sendable (VoiceEvent) -> Void) {
        self.converter = converter
        self.format = format
        self.input = input
        self.onEvent = onEvent
    }

    func take(_ buffer: AVAudioPCMBuffer) {
        if let samples = buffer.floatChannelData?[0] {
            let level = VoiceText.level(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
            let onEvent = onEvent
            Task { @MainActor in onEvent(.level(level)) }
        }
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up))
        guard capacity > 0, let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
        nonisolated(unsafe) let source = buffer
        nonisolated(unsafe) var supplied = false
        var error: NSError?
        let status = converter.convert(to: converted, error: &error) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return source
        }
        guard status != .error, converted.frameLength > 0 else { return }
        input.yield(AnalyzerInput(buffer: converted))
    }
}

#if DEBUG
/// `-fixture-voice`: speaks the board's sentence a word at a time, settling every few words, without a microphone.
nonisolated final class FixtureVoiceEngine: VoiceEngine, @unchecked Sendable {
    static let words = "Yes, switch them, and make the timing match the desktop".split(separator: " ").map(String.init)
    private var task: Task<Void, Never>?
    private var heard = 0
    private var settledCount = 0
    private var onEvent: (@MainActor @Sendable (VoiceEvent) -> Void)?

    func start(_ onEvent: @escaping @MainActor @Sendable (VoiceEvent) -> Void) async throws {
        self.onEvent = onEvent
        task = Task {
            for count in 1...Self.words.count {
                try? await Task.sleep(for: .milliseconds(300))
                if Task.isCancelled { return }
                await onEvent(.level(Float(count % 4 + 1) / 5))
                heard = count
                let pending = Self.words[settledCount..<count].joined(separator: " ")
                if count - settledCount == 4 {
                    settledCount = count
                    await onEvent(.words(pending, isFinal: true))
                } else {
                    await onEvent(.words(pending, isFinal: false))
                }
            }
        }
    }

    func finish() async {
        task?.cancel()
        await task?.value
        if heard > settledCount, let onEvent {
            await onEvent(.words(Self.words[settledCount..<heard].joined(separator: " "), isFinal: true))
        }
    }

    func cancel() async {
        task?.cancel()
    }
}
#endif

/// Where the composer was while you speak: cross, the sound of your voice, the time, and the tick, with your words
/// above it as they come.
struct VoiceBar: View {
    let voice: VoiceInput
    let send: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            transcript
            HStack(spacing: 10) {
                Button { voice.cancel() } label: {
                    Image("lucide-x").font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
                        .accessibilityHidden(true)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.glass).buttonBorderShape(.circle)
                .accessibilityLabel("Cancel dictation").accessibilityIdentifier("voice-cancel")
                VoiceLevels(levels: voice.levels)
                    .frame(maxWidth: .infinity, minHeight: 28, maxHeight: 28)
                    .accessibilityHidden(true)
                elapsed
                if voice.phase == .finishing {
                    ProgressView().frame(width: 44, height: 44).accessibilityLabel("Finishing")
                } else {
                    Button {
                        Task { send(await voice.finish()) }
                    } label: {
                        Image("lucide-check").font(.body.weight(.semibold)).frame(width: 32, height: 32)
                    }
                    .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
                    .disabled(voice.phase != .listening)
                    .accessibilityLabel("Send").accessibilityIdentifier("voice-done")
                }
            }
            .padding(6)
            .glassEffect(.regular, in: .capsule)
        }
        .sensoryFeedback(.start, trigger: voice.phase) { _, phase in phase == .listening }
    }

    @ViewBuilder private var transcript: some View {
        Group {
            if voice.text.isEmpty {
                Text(voice.phase == .starting ? "Getting ready…" : "Listening…").foregroundStyle(ZerosColor.secondary)
            } else {
                Text(words)
            }
        }
        .font(.body)
        // Every line you said stays readable: the bubble takes the height its words need rather than being squeezed
        // by the bar under the chat.
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.vertical, 12)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(ZerosColor.quiet.opacity(0.4), lineWidth: 0.5))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("voice-transcript")
    }

    /// Settled words in ink, the guess still changing after them dimmer.
    private var words: AttributedString {
        var settled = AttributedString(voice.volatile.isEmpty || voice.settled.isEmpty ? voice.settled : voice.settled + " ")
        settled.foregroundColor = ZerosColor.ink
        var guess = AttributedString(voice.volatile)
        guess.foregroundColor = ZerosColor.secondary
        return settled + guess
    }

    @ViewBuilder private var elapsed: some View {
        if let start = voice.startedAt {
            Text(timerInterval: start...Date.distantFuture, countsDown: false)
                .font(.footnote.monospacedDigit()).foregroundStyle(ZerosColor.secondary)
                .fixedSize()
                .accessibilityLabel("Recording")
        }
    }
}

/// Bars for the newest loudness readings, quiet ones dimmer, as on the board.
private struct VoiceLevels: View {
    let levels: [Float]

    var body: some View {
        Canvas { context, size in
            let count = CGFloat(levels.count)
            let gap: CGFloat = 3
            let width = max(1.5, (size.width - gap * (count - 1)) / count)
            for (index, level) in levels.enumerated() {
                let height = max(3, size.height * CGFloat(level))
                let x = CGFloat(index) * (width + gap)
                let bar = CGRect(x: x, y: (size.height - height) / 2, width: width, height: height)
                context.fill(Path(roundedRect: bar, cornerRadius: width / 2),
                             with: .color(level > 0.15 ? ZerosColor.ink : ZerosColor.quiet))
            }
        }
    }
}

/// Why dictation couldn't start, with the way to fix it.
struct VoiceProblemNotice: View {
    let problem: VoiceProblemKind
    let dismiss: () -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        HStack {
            Label(message, systemImage: "mic.slash").font(.footnote).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if problem == .microphone || problem == .speech, let settings = URL(string: UIApplication.openSettingsURLString) {
                Button("Settings") { openURL(settings) }.frame(minHeight: 44)
            } else {
                Button("OK", action: dismiss).frame(minHeight: 44)
            }
        }
        .padding(.horizontal, 18)
        .accessibilityIdentifier("voice-problem")
    }

    private var message: LocalizedStringKey {
        switch problem {
        case .microphone: "Turn on Microphone for Zeros in Settings to dictate."
        case .speech: "Turn on Speech Recognition for Zeros in Settings to dictate."
        case .language: "Dictation isn’t available for your language on this iPhone."
        case .failed: "Couldn’t start dictation. Try again."
        case .nothingHeard: "Nothing heard"
        }
    }
}
