#if DEBUG
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The message field's parts on their own, each with made-up content: `-composer-lab tiles-34`.
struct ComposerLab: View {
    /// What comes behind `-composer-lab`: the part's name, then the drawing's number.
    static let name: String? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-composer-lab") else { return nil }
        return index + 1 < arguments.count ? arguments[index + 1] : "drop"
    }()

    var body: some View {
        let name = Self.name ?? ""
        switch name.prefix(while: { $0 != "-" }) {
        case "words": ComposerWordsLab(name: name)
        case "tiles": ComposerTilesLab(name: name)
        case "list": ComposerListLab(name: name)
        case "menu": ComposerMenuLab(name: name)
        case "voice": ComposerVoiceLab(name: name)
        case "add": ComposerAddLab(name: name)
        case "share": ComposerShareLab(name: name)
        default: ComposerDropLab(showsPhotos: name == "drop-photos")
        }
    }
}

/// The page around a part, as in the drawings: the chat behind it, and the part at the bottom, on the keyboard when
/// there is one.
struct ComposerLabPage<Part: View>: View {
    var title = "iOS native redesign"
    var subtitle = "zeros · Working rows"
    @ViewBuilder let part: () -> Part

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("how does the run stream loader work on iOS?")
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(ZerosColor.surface, in: .rect(cornerRadius: 20))
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    Text("PuzzleGlyph already draws it, with the same pattern and timing as the Mac. A new row starts every 95 ms and moves one tile in 140 ms.")
                    Text("The rows on Home still use the agent mark. I would switch them too, so that one loader means one thing everywhere.")
                }
                .foregroundStyle(ZerosColor.ink).padding(.horizontal, 20).padding(.top, 8)
            }
            .defaultScrollAnchor(.bottom)
            .scrollEdgeEffectHidden(true, for: .bottom)
            .safeAreaInset(edge: .bottom, spacing: 8) { part() }
            .background(ZerosColor.canvas)
            .navigationTitle(title).navigationSubtitle(subtitle).navigationBarTitleDisplayMode(.inline)
        }
    }
}

/// A page to try dragging into: the picker's panel, things to drag, and what happened in words.
struct ComposerDropLab: View {
    @State private var picked: [PhotosPickerItem] = []
    @State var showsPhotos: Bool
    @State private var hover: ComposerHover?
    @State private var events: [String] = []
    @State private var tiles: [Tile] = []
    @State private var row = CGRect.zero

    struct Tile: Identifiable {
        let id: String
        let name: String
        var picture: UIImage?
        var isThere = false
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("The rows on Home still use the agent mark. I would switch them too, so that one loader means one thing everywhere.")
                    Text(events.joined(separator: "\n")).font(.caption.monospaced()).accessibilityIdentifier("lab-events")
                    HStack {
                        LabSource(names: ["picture.png"]).frame(width: 80, height: 60).accessibilityIdentifier("lab-one")
                        LabSource(names: ["a.png", "b.png", "c.png"]).frame(width: 80, height: 60)
                            .accessibilityIdentifier("lab-three")
                        LabSource(names: ["old-assets.zip"]).frame(width: 80, height: 60).accessibilityIdentifier("lab-zip")
                    }
                }
                .padding(20)
            }
            .safeAreaInset(edge: .bottom) {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        ForEach(tiles) { tile in
                            ZStack {
                                Color.gray.opacity(0.3)
                                if let picture = tile.picture { Image(uiImage: picture).resizable().scaledToFill() }
                            }
                            .frame(width: 64, height: 64).clipShape(.rect(cornerRadius: 16))
                            .opacity(tile.isThere ? 1 : 0)
                            .accessibilityElement().accessibilityIdentifier("lab-tile").accessibilityLabel(tile.name)
                        }
                    }
                    .frame(height: tiles.isEmpty ? 0 : 64, alignment: .leading)
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { row = $0 }
                    HStack {
                        Text("Send follow up").foregroundStyle(.secondary)
                        Spacer()
                        Button("Photos") { showsPhotos = true }.accessibilityIdentifier("lab-photos")
                    }
                }
                .padding(14)
                .background(ZerosColor.surface, in: .rect(cornerRadius: 28))
                .padding(.horizontal, 10)
                .padding(.bottom, showsPhotos ? ComposerPhotosPanel.height - 20 : 0)
            }
            .overlay { ComposerDropGlass(hover: hover) }
            .background {
                ComposerDropCatcher(hover: { hover = $0; say($0.map { "over " + ($0.refusal ?? "yes") } ?? "gone") },
                                    drop: drop, landing: landing, landed: land)
            }
            .navigationTitle("iOS native redesign").navigationBarTitleDisplayMode(.inline)
        }
        .sheet(isPresented: $showsPhotos) {
            ComposerPhotosPanel(picked: $picked, limit: 100, camera: {}, close: { showsPhotos = false }, measured: { _ in })
        }
        .onChange(of: picked) { _, now in say("picked \(now.count)") }
    }

    private func say(_ event: String) { events.append(event) }

    private func drop(_ providers: [NSItemProvider]) -> [String] {
        say("drop \(providers.count) \(providers.first?.registeredTypeIdentifiers.joined(separator: ",") ?? "")")
        return providers.map { provider in
            let id = UUID().uuidString
            withAnimation(.easeOut(duration: 0.35)) { tiles.append(Tile(id: id, name: ComposerProvider.name(provider))) }
            if let type = ComposerProvider.type(provider) {
                provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                    let data = url.flatMap { try? Data(contentsOf: $0) }
                    Task { @MainActor in
                        say(data.map { "read \(type.identifier) \($0.count > 0)" } ?? "error \(error?.localizedDescription ?? "")")
                        guard let index = tiles.firstIndex(where: { $0.id == id }) else { return }
                        tiles[index].picture = data.flatMap(UIImage.init(data:))
                    }
                }
            }
            return id
        }
    }

    private func landing(_ id: String) -> CGRect? {
        guard let index = tiles.firstIndex(where: { $0.id == id }) else { return nil }
        // The row is as high as it will be only after this: its bottom stays where it is.
        return CGRect(x: row.minX + CGFloat(index) * 72, y: row.maxY - 64, width: 64, height: 64)
    }

    private func land(_ id: String, _ look: UIImage?) {
        guard let index = tiles.firstIndex(where: { $0.id == id }), !tiles[index].isThere else { return }
        if tiles[index].picture == nil { tiles[index].picture = look }
        tiles[index].isThere = true
        say("landed \(index)\(look == nil ? " unseen" : "")")
    }
}

/// Something to drag: one or more pictures, or a zip file.
private struct LabSource: UIViewRepresentable {
    let names: [String]

    func makeUIView(context: Context) -> UIImageView {
        let view = UIImageView(image: Self.picture(names.count))
        view.isUserInteractionEnabled = true
        view.isAccessibilityElement = true
        let drag = UIDragInteraction(delegate: context.coordinator)
        drag.isEnabled = true
        view.addInteraction(drag)
        return view
    }

    func updateUIView(_ view: UIImageView, context: Context) {}

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIImageView, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions()
    }

    func makeCoordinator() -> Coordinator { Coordinator(names: names) }

    static func picture(_ seed: Int) -> UIImage {
        UIGraphicsImageRenderer(size: CGSize(width: 320, height: 240)).image { context in
            UIColor(hue: CGFloat(seed) * 0.17, saturation: 0.5, brightness: 0.8, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 320, height: 240))
        }
    }

    @MainActor final class Coordinator: NSObject, UIDragInteractionDelegate {
        let names: [String]
        init(names: [String]) { self.names = names }

        func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: any UIDragSession) -> [UIDragItem] {
            names.map { name in
                let type = UTType(filenameExtension: (name as NSString).pathExtension) ?? .data
                let bytes = type == .zip ? Data("PK".utf8) : LabSource.picture(name.count).pngData() ?? Data()
                let provider = NSItemProvider()
                provider.suggestedName = name
                provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
                    done(bytes, nil)
                    return nil
                }
                return UIDragItem(itemProvider: provider)
            }
        }
    }
}
#endif
