import SwiftUI
import ZerosCore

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
        HStack(spacing: 10) {
            ComposerRoundButton(image: "lucide-x", label: "Cancel", side: 36, filled: false, action: cancel)
                .accessibilityIdentifier("dictation-cancel")
            ComposerWave(levels: isListening ? levels : levels.map { _ in 0 })
            time.font(.custom("GeistMono-Regular", size: 14, relativeTo: .footnote))
                .foregroundStyle(ZerosColor.secondary)
                .accessibilityIdentifier("dictation-time")
            if isListening { tick } else { loader }
        }
        .padding(.leading, 6).padding(.trailing, 8)
        .frame(minHeight: 36)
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
        .composerTouch(32)
        .accessibilityLabel("Done")
        .accessibilityIdentifier("dictation-done")
    }

    private var loader: some View {
        disc(ZerosColor.ink.opacity(0.10)) {
            // The loader is grey, and here it is as light as the ×.
            ZerosColor.ink.frame(width: 16, height: 16).mask { RunStream(phase: 0, since: waitingSince, side: 16) }
        }
        .composerTouch(32)
        .accessibilityElement()
        .accessibilityLabel(phase == .finishing ? "Finishing" : "Getting ready…")
        .accessibilityIdentifier("dictation-loader")
    }

    private func disc(_ fill: Color, @ViewBuilder _ face: () -> some View) -> some View {
        face()
            .frame(width: 32, height: 32)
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
        .frame(minWidth: 0, maxWidth: .infinity)
        .frame(height: 26).clipped()
        .animation(reduceMotion ? nil : .linear(duration: 0.1), value: levels)
        .accessibilityHidden(true)
    }
}

struct ComposerInlineDictation<Tiles: View>: View {
    let speech: ComposerSpeech
    let tiles: Tiles?
    let controls: ComposerDictationBar
    @ScaledMetric(relativeTo: .body) private var scaledLine: CGFloat = 23
    private var line: CGFloat { scaledLine.rounded(.up) }
    @State private var height: CGFloat = 0
    @State private var cursorHeight: CGFloat = 0
    @State private var position = ScrollPosition(y: 0)

    private var visibleHeight: CGFloat {
        let lines = min(CGFloat(ComposerSize.lines), max(1, (260 / line).rounded(.down)))
        return min(max(height, line), lines * line)
    }

    private var offset: CGFloat {
        let end = speech.after.string.isEmpty ? height : min(cursorHeight, height)
        return max(0, end - visibleHeight)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            tiles
            if !speech.edit.text.isBlank {
                ScrollView {
                    words.frame(maxWidth: .infinity, alignment: .leading)
                        .background(alignment: .topLeading) {
                            // Measure to the insertion point at the same width. Neither measurement depends on scrolling.
                            if !speech.after.string.isEmpty {
                                throughSpeech.fixedSize(horizontal: false, vertical: true)
                                    .hidden().accessibilityHidden(true)
                                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { cursorHeight = $0 }
                            }
                        }
                        .font(.body).lineHeight(.exact(points: line))
                        .padding(.horizontal, 16)
                        .accessibilityAddTraits(.updatesFrequently)
                        .accessibilityIdentifier("dictation-words")
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                }
                .frame(height: visibleHeight)
                .scrollPosition($position)
                .onChange(of: offset, initial: true) { position.scrollTo(y: offset) }
                .onChange(of: speech) { if position.isPositionedByUser { position.scrollTo(y: offset) } }
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicators(.hidden)
            }
            controls
        }
        .padding(.top, 12).padding(.bottom, 8)
        .modifier(ComposerInlineGlass(corner: 26))
        .contentShape(.accessibility, .rect)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer")
    }

    private var throughSpeech: Text {
        let before = Text(verbatim: speech.before.spoken).foregroundStyle(ZerosColor.secondary)
        let settled = Text(verbatim: speech.settled).foregroundStyle(ZerosColor.ink)
        let volatile = Text(verbatim: speech.volatile).foregroundStyle(ZerosColor.quiet)
        return Text("\(before)\(settled)\(volatile)")
    }

    private var words: Text {
        let after = Text(verbatim: speech.after.spoken).foregroundStyle(ZerosColor.secondary)
        return Text("\(throughSpeech)\(after)")
    }
}

extension ComposerInlineDictation {
    init(voice: VoiceInput, text: ComposerText, selection: NSRange, tiles: Tiles?,
         cancel: @escaping () -> Void, finish: @escaping () -> Void) {
        self.init(speech: ComposerSpeech(voice.settled, volatile: voice.volatile, in: text, at: selection),
                  tiles: tiles, controls: ComposerDictationBar(phase: voice.phase, levels: voice.levels,
                                                             startedAt: voice.startedAt, cancel: cancel, finish: finish))
    }

    init(voice: VoiceInput, draft: String, selection: NSRange? = nil, tiles: Tiles?,
         cancel: @escaping () -> Void, finish: @escaping () -> Void) {
        self.init(voice: voice, text: ComposerText(draft), selection: selection ?? NSRange(location: draft.utf16.count, length: 0),
                  tiles: tiles, cancel: cancel, finish: finish)
    }
}

extension ComposerInlineDictation where Tiles == EmptyView {
    init(voice: VoiceInput, draft: String, selection: NSRange? = nil,
         cancel: @escaping () -> Void, finish: @escaping () -> Void) {
        self.init(voice: voice, draft: draft, selection: selection, tiles: nil, cancel: cancel, finish: finish)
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
        case .language, .failed:
            ComposerLine(String(localized: "Dictation can’t start right now"), "Try again", action: again)
        }
    }
}
