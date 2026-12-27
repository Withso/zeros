#if DEBUG
import SwiftUI
import UIKit
import ZerosCore

/// Adding something. `add-15` is the + menu, and `add-15-none` the same without a camera. `add-18` opens the camera,
/// which a simulator doesn't have, `add-20` the files and `add-21` the chats. `add-19` and `add-50` are lines above the
/// field, and `add-25` copies a picture and offers it.
struct ComposerAddLab: View {
    let name: String
    @State private var text = ""
    @State private var said = "nothing"
    @State private var showsCamera = false
    @State private var showsFiles = false
    @State private var showsChats = false
    @State private var isCameraOff = false
    @State private var offer = ComposerPasteOffer()

    var body: some View {
        ComposerLabPage {
            VStack(alignment: .leading, spacing: ComposerSize.cardGap) {
                above.padding(.horizontal, ComposerSize.openMargin)
                ComposerLabField(text: $text, speak: {}) { menu }
            }
            .padding(.bottom, BottomGap.of(34))
            // What a test reads, out of sight.
            .background {
                Color.clear.accessibilityElement().accessibilityLabel(said).accessibilityIdentifier("lab-said")
            }
        }
        .offersPaste(offer)
        .onChange(of: text) {
            offer.close()
            isCameraOff = false
        }
        .fullScreenCover(isPresented: $showsCamera) {
            ComposerCamera { said = "photo of \($0.count) bytes" }.ignoresSafeArea()
        }
        .sheet(isPresented: $showsFiles) {
            ComposerFiles { said = "files " + $0.map(\.lastPathComponent).joined(separator: ", ") }.ignoresSafeArea()
        }
        .sheet(isPresented: $showsChats) {
            ComposerChatsSheet(here: Self.here, elsewhere: Self.elsewhere) {
                said = "chats " + $0.joined(separator: ", ")
            }
        }
        .task { await open() }
    }

    @ViewBuilder private var above: some View {
        if isCameraOff { ComposerCameraOffLine() }
        if name == "add-50" { ComposerLine(ComposerLine.leftOut(12)) }
        if offer.isShown {
            ComposerPasteButton { pictures in
                said = "pasted \(pictures.count)"
                offer.close()
            }
            .padding(.leading, 4)
        }
    }

    private var menu: some View {
        ComposerAddMenu(side: ComposerSize.closedButton, photos: { said = "photos" },
                        camera: name == "add-15-none" ? nil : { said = "camera" }, files: { said = "files" },
                        chat: { said = "chat" }, repositoryFile: { said = "repository" },
                        pullRequest: { said = "pull request" }, commands: { said = "commands" })
    }

    private func open() async {
        switch name {
        case "add-18": if ComposerCamera.isThere { showsCamera = await ComposerCamera.mayOpen() }
        case "add-19": isCameraOff = true
        case "add-20": showsFiles = true
        case "add-21": showsChats = true
        case "add-25": await Self.copyPicture(for: offer)
        default: break
        }
    }

    static func copyPicture(for offer: ComposerPasteOffer) async {
        // The first read establishes the baseline, even on a fresh install.
        await offer.look().value
        UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 60, height: 60)).image { context in
            UIColor.systemOrange.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 60, height: 60))
        }
        // The count goes up only after this.
        try? await Task.sleep(for: .milliseconds(300))
        offer.look()
    }

    private static let here = [chat("Bottom bar", hours: 24), chat("Release notes", hours: 48)]
    private static let elsewhere = [chat("Parity executor", hours: 2), chat("Claude context size", hours: 24),
                                    chat("Docs cleanup", hours: 72), chat("Onboarding copy", hours: 120)]

    private static func chat(_ title: String, hours: Double) -> ComposerChat {
        ComposerChat(id: title, title: title, repository: "zeros", usedAt: .now.addingTimeInterval(-hours * 3600))
    }
}
#endif
