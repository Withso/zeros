import SwiftUI
import ZerosCore

/// Takes the field's place while you speak: ×, your voice as a moving wave, the time, and the tick. While the iPhone
/// gets ready, and after the tick until the last words are finished, the wave lies still and the loader stands in the
/// tick's place.
struct ComposerDictationBar: View {
    let phase: VoiceInput.Phase
    /// The newest loudness readings, 0...1, oldest first.
    let levels: [Float]
    let startedAt: Date?
    let cancel: () -> Void
    let finish: () -> Void
    /// Since when the loader runs, which is also when the time stopped.
    @State private var waitingSince: Date?

    private var isListening: Bool { phase == .listening }

    var body: some View {
        HStack(spacing: 12) {
            ComposerRoundButton(image: "lucide-x", label: "Cancel", side: ComposerSize.closedButton, action: cancel)
                .accessibilityIdentifier("dictation-cancel")
            ComposerWave(levels: isListening ? levels : levels.map { _ in 0 })
            time.font(.custom("GeistMono-Regular", size: 14, relativeTo: .footnote))
                .foregroundStyle(ZerosColor.secondary)
                .accessibilityIdentifier("dictation-time")
            if isListening { tick } else { loader }
        }
        .padding(.horizontal, 10)
        .frame(height: ComposerSize.closedHeight)
        .glassEffect(.regular, in: .capsule)
        .onChange(of: isListening, initial: true) { _, isListening in waitingSince = isListening ? nil : .now }
        .sensoryFeedback(.start, trigger: isListening) { _, isListening in isListening }
    }

    @ViewBuilder private var time: some View {
        if let startedAt {
            Text(timerInterval: startedAt...Date.distantFuture, pauseTime: waitingSince, countsDown: false)
                // It would take the wave's room.
                .fixedSize()
        } else {
            Text(Duration.zero, format: .time(pattern: .minuteSecond)).fixedSize()
        }
    }

    private var tick: some View {
        Button(action: finish) {
            disc(ZerosColor.ink) {
                Image("lucide-check").font(.system(size: 17, weight: .semibold)).foregroundStyle(ZerosColor.canvas)
            }
        }
        .buttonStyle(.plain)
        .composerTouch(ComposerSize.closedButton)
        .accessibilityLabel("Done")
        .accessibilityIdentifier("dictation-done")
    }

    private var loader: some View {
        disc(ZerosColor.ink.opacity(0.10)) {
            // The loader is grey, and here it is as light as the ×.
            ZerosColor.ink.frame(width: 16, height: 16).mask { RunStream(phase: 0, since: waitingSince, side: 16) }
        }
        .composerTouch(ComposerSize.closedButton)
        .accessibilityElement()
        .accessibilityLabel(phase == .finishing ? "Finishing" : "Getting ready…")
        .accessibilityIdentifier("dictation-loader")
    }

    private func disc(_ fill: Color, @ViewBuilder _ face: () -> some View) -> some View {
        face()
            .frame(width: ComposerSize.closedButton, height: ComposerSize.closedButton)
            .background(fill, in: .circle)
            .frame(width: ComposerSize.touch, height: ComposerSize.touch)
            .contentShape(.circle)
    }
}

/// One bar for each reading, over the whole width: the newest comes in at the right and moves to the left. Silence is
/// a grey dot.
private struct ComposerWave: View {
    let levels: [Float]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 0) {
            ForEach(levels.indices, id: \.self) { index in
                let level = CGFloat(levels[index])
                Capsule().fill(level > 0.1 ? ZerosColor.ink : Color(white: 0.37))
                    .frame(width: 3, height: 3 + 23 * level)
                    .frame(maxWidth: .infinity)
            }
        }
        .frame(height: 26)
        .animation(reduceMotion ? nil : .linear(duration: 0.1), value: levels)
        .accessibilityHidden(true)
    }
}

/// The message while you speak, above the bar: what you had written stays grey, and what you say stands at the
/// cursor in white, the words that can still change grey.
struct ComposerDictationCard<Tiles: View>: View {
    let speech: ComposerSpeech
    /// The row of tiles, when the message has any.
    let tiles: Tiles?
    /// How a pill stands between the words.
    let pill: (ComposerPill) -> Text
    @ScaledMetric(relativeTo: .body) private var line: CGFloat = 24
    @State private var height: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            tiles
            ScrollView {
                words.font(.body).lineHeight(.multiple(factor: 24 / 17))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .accessibilityAddTraits(.updatesFrequently)
                    .accessibilityIdentifier("dictation-words")
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            }
            // As high as its words, up to what the field shows of them, and then the newest stay in sight.
            .frame(height: min(max(height, line), line * CGFloat(ComposerSize.lines)))
            .defaultScrollAnchor(.bottom)
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicators(.hidden)
        }
        .padding(.top, tiles == nil ? 14 : 12).padding(.bottom, 14)
        .composerCard()
    }

    private var words: Text {
        let settled = Text(verbatim: speech.settled).foregroundStyle(ZerosColor.ink)
        let volatile = Text(verbatim: speech.volatile).foregroundStyle(ZerosColor.quiet)
        return Text("\(written(speech.before))\(settled)\(volatile)\(written(speech.after))")
    }

    private func written(_ text: ComposerText) -> Text {
        text.parts.reduce(Text(verbatim: "")) { written, part in
            switch part {
            case .words(let words): Text("\(written)\(Text(verbatim: words))")
            case .pill(let named): Text("\(written)\(pill(named))")
            }
        }
        .foregroundStyle(ZerosColor.secondary)
    }
}

/// Why dictation stopped by itself or can't start, above the field.
struct ComposerDictationLine: View {
    let problem: VoiceProblemKind
    let again: () -> Void

    var body: some View {
        switch problem {
        case .nothingHeard:
            ComposerLine(String(localized: "Nothing heard"), "Try again", action: again)
        case .microphone:
            ComposerSettingsLine(text: String(localized: "The microphone is off for Zeros"))
        // Speech recognition has a switch of its own on the same page.
        case .speech:
            ComposerSettingsLine(text: String(localized: "Dictation can’t start right now"))
        case .language, .failed:
            ComposerLine(String(localized: "Dictation can’t start right now"), "Try again", action: again)
        }
    }
}
