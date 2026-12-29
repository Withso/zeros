#if DEBUG
import SwiftUI
import ZerosCore

/// Speaking. `voice-76` to `voice-78` stand still, `voice-79` to `voice-81` are the lines above the field, and
/// `voice-talk` and `voice-quiet` run: one with a made-up voice, one with nobody speaking.
struct ComposerVoiceLab: View {
    let name: String

    var body: some View {
        switch name {
        case "voice-77":
            still(ComposerSpeech("Yes, switch them, and make the timing match the Mac.", in: ComposerText(),
                                 at: NSRange()), phase: .finishing, seconds: 8)
        case "voice-78":
            still(ComposerSpeech("And keep our colours but", volatile: "make the",
                                 in: ComposerText("match this layout,"), at: NSRange(location: 18, length: 0)),
                  seconds: 5, picture: true)
        case "voice-79": VoiceLabLine(problem: .nothingHeard)
        case "voice-80": VoiceLabLine(problem: .microphone)
        case "voice-81": VoiceLabLine(problem: .failed)
        case "voice-talk": VoiceLabTalk(voice: VoiceInput { FixtureVoiceEngine() })
        case "voice-quiet": VoiceLabTalk(voice: VoiceInput(givesUpAfter: .seconds(2)) { VoiceLabSilence() })
        default:
            still(ComposerSpeech("Yes, switch them, and make the timing match the", volatile: "Mac", in: ComposerText(),
                                 at: NSRange()), seconds: 7)
        }
    }

    private func still(_ speech: ComposerSpeech, phase: VoiceInput.Phase = .listening, seconds: Double,
                       picture: Bool = false) -> some View {
        ComposerLabPage {
            VStack(spacing: ComposerSize.cardGap) {
                ComposerDictationCard(speech: speech, tiles: picture ? VoiceLabTile() : nil,
                                      pill: { Text(verbatim: $0.label) })
                    .padding(.horizontal, ComposerSize.openMargin)
                ComposerDictationBar(phase: phase, levels: Self.levels, startedAt: .now.addingTimeInterval(-seconds),
                                     cancel: {}, finish: {})
                    .padding(.horizontal, ComposerSize.closedMargin)
            }
            .padding(.bottom, BottomGap.of(34))
        }
    }

    /// The drawing's wave.
    private static let levels: [Float] = {
        let heights: [Float] = [6, 10, 16, 22, 14, 8, 18, 26, 20, 12, 8, 14, 24, 18, 10, 6]
        return (0..<VoiceInput.bars).map { (heights[$0 % heights.count] - 3) / 23 }
    }()
}

private struct VoiceLabTile: View {
    var body: some View {
        Image("lucide-image").foregroundStyle(ZerosColor.secondary)
            .frame(width: ComposerSize.tile, height: ComposerSize.tile)
            .background(ZerosColor.surface, in: .rect(cornerRadius: ComposerSize.tileCorner))
            .padding(.horizontal, 12)
    }
}

/// The whole way: the field with something in it, speaking at its cursor, and the words in the field.
private struct VoiceLabTalk: View {
    @State var voice: VoiceInput
    @State private var text = "match this layout, please"
    private let cursor = NSRange(location: 18, length: 0)

    private var speech: ComposerSpeech {
        ComposerSpeech(voice.settled, volatile: voice.volatile, in: ComposerText(text), at: cursor)
    }

    var body: some View {
        ComposerLabPage {
            VStack(spacing: ComposerSize.cardGap) {
                if voice.active {
                    ComposerDictationCard(speech: speech, tiles: nil as EmptyView?,
                                          pill: { Text(verbatim: $0.label) })
                        .padding(.horizontal, ComposerSize.openMargin)
                    ComposerDictationBar(phase: voice.phase, levels: voice.levels, startedAt: voice.startedAt,
                                         cancel: voice.cancel, finish: finish)
                        .padding(.horizontal, ComposerSize.closedMargin)
                } else {
                    if let problem = voice.problem {
                        ComposerDictationLine(problem: problem, again: speak)
                            .padding(.horizontal, ComposerSize.openMargin)
                    }
                    ComposerLabField(text: $text, speak: speak) { VoiceLabAdd() }
                }
            }
            .padding(.bottom, BottomGap.of(34))
        }
        .onChange(of: text) { voice.dismissProblem() }
    }

    private func speak() { Task { await voice.start() } }

    private func finish() {
        Task {
            let words = await voice.finish()
            text = ComposerSpeech(words, in: ComposerText(text), at: cursor).edit.text.string
        }
    }
}

private struct VoiceLabLine: View {
    @State var problem: VoiceProblemKind?
    @State private var text = ""

    var body: some View {
        ComposerLabPage {
            VStack(spacing: ComposerSize.cardGap) {
                if let problem {
                    ComposerDictationLine(problem: problem) { self.problem = nil }
                        .padding(.horizontal, ComposerSize.openMargin)
                }
                ComposerLabField(text: $text, speak: {}) { VoiceLabAdd() }
            }
            .padding(.bottom, BottomGap.of(34))
        }
        .onChange(of: text) { problem = nil }
    }
}

private struct VoiceLabAdd: View {
    var body: some View {
        ComposerRoundButton(image: "lucide-plus", label: "Add", side: ComposerSize.closedButton) {}
    }
}

/// The field at rest, with only what these samples need of it.
struct ComposerLabField<Add: View>: View {
    @Binding var text: String
    let speak: () -> Void
    @ViewBuilder let add: () -> Add

    var body: some View {
        HStack(spacing: 10) {
            add()
            TextField("Send follow up", text: $text).accessibilityIdentifier("lab-field")
            ComposerRoundButton(image: "lucide-mic", label: "Dictate", side: ComposerSize.closedButton, action: speak)
                .accessibilityIdentifier("lab-speak")
        }
        .padding(.horizontal, 10)
        .frame(height: ComposerSize.closedHeight)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, ComposerSize.closedMargin)
    }
}

/// A microphone in a quiet room.
private nonisolated final class VoiceLabSilence: VoiceEngine {
    func start(_ onEvent: @escaping @MainActor @Sendable (VoiceEvent) -> Void) async throws {}
    func finish() async {}
    func cancel() async {}
}
#endif
