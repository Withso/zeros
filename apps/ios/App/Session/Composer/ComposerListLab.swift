#if DEBUG
import SwiftUI
import ZerosCore

/// The list above the field, with the words of the drawings: `-composer-lab list-52`. The files, commands and
/// pull requests are the drawings' too, and the loader finds and orders them as in a chat.
struct ComposerListLab: View {
    @State private var text: ComposerText
    @State private var picking: ComposerPicking
    @State private var selection = NSRange(location: .max, length: 0)
    @State private var isEditing = true
    @State private var action = ""

    init(name: String) {
        let file = ComposerPill(kind: .file, value: "apps/ios/App/Design/ActivityLead.swift")
        let (words, desk): (ComposerText, LabDesk) = switch name {
        case "list-53": (ComposerText("change @puz"), LabDesk(files: .never))
        case "list-54": (ComposerText("change @puzzel"), LabDesk(files: .nothing))
        case "list-55": (ComposerText("change @puz"), LabDesk(files: .secondTime))
        case "list-57": (ComposerText("/co"), LabDesk())
        case "list-58": (ComposerText("/zer"), LabDesk())
        case "list-59": (ComposerText("take the icons from #16"), LabDesk())
        default: (ComposerText([.words("change "), .pill(file), .words(" and @puz")]), LabDesk())
        }
        _text = State(initialValue: words)
        _picking = State(initialValue: ComposerPicking(loader: desk.loader, agent: { "claude" }, live: {
            [SlashCommand(name: "cost", description: "What this chat has used"),
             SlashCommand(name: "context", description: "What fills the model’s memory")]
        }, repository: nil))
    }

    var body: some View {
        ComposerLabPage {
            VStack(spacing: ComposerSize.cardGap) {
                if picking.isOpen {
                    ComposerListCard(picking: picking, choose: choose).transition(.opacity)
                }
                field
            }
            .animation(.easeOut(duration: 0.2), value: picking.isOpen)
            .padding(.horizontal, ComposerSize.openMargin).padding(.bottom, 12)
        }
        .onAppear(perform: follow)
        .onChange(of: text, follow)
        .onChange(of: selection, follow)
    }

    private var field: some View {
        VStack(alignment: .leading, spacing: 12) {
            ComposerTextView(text: $text, selection: $selection, isEditing: $isEditing, placeholder: "Send follow up",
                             workspace: "lab", isListOpen: picking.isOpen, pillMenu: { _, _ in nil },
                             key: { _ in false }, pastes: { _ in }, pastesLong: { _ in }, overflows: { _ in })
            // What goes to the agent.
            HStack {
                Text(verbatim: text.sent).accessibilityIdentifier("lab-sent")
                if !action.isEmpty { Text(verbatim: action).accessibilityIdentifier("lab-action") }
            }
            .font(.caption).foregroundStyle(ZerosColor.secondary).padding(.horizontal, 16)
        }
        .padding(.vertical, 14)
        .composerCard(corner: ComposerSize.openCorner)
    }

    private func follow() { picking.follow(text, cursor: min(selection.location, text.string.utf16.count)) }

    private func choose(_ row: ComposerPicking.Row) {
        guard let choice = picking.choose(row, in: text) else { return }
        text = choice.edit.text
        selection = NSRange(location: choice.edit.cursor, length: 0)
        action = choice.action.map { "\($0)" } ?? ""
    }
}

/// The workspace and the server of the sample.
private actor LabDesk {
    enum Files { case known, nothing, never, secondTime }

    private let files: Files
    private var asked = 0

    init(files: Files = .known) { self.files = files }

    nonisolated var loader: ComposerListLoader {
        ComposerListLoader(api: URL(string: "https://sample.invalid")!, workspace: Self.workspace,
                           live: { op, _, _ in try await self.live(op) },
                           fetch: { request in Data((request.httpMethod == "POST" ? Self.merged : Self.open).utf8) })
    }

    private func live(_ op: String) async throws -> CloudJSONValue {
        guard op == "file.tree" else { return try Self.json(Self.skills) }
        asked += 1
        switch files {
        case .known: break
        case .nothing: return try Self.json(#"{"files":[]}"#)
        case .never: try await Task.sleep(for: .seconds(3600))
        case .secondTime: if asked == 1 { throw URLError(.timedOut) }
        }
        return try Self.json(Self.tree)
    }

    private static func json(_ text: String) throws -> CloudJSONValue {
        try JSONDecoder().decode(CloudJSONValue.self, from: Data(text.utf8))
    }

    private static let tree = #"""
    {"files":["apps/desktop/src/renderer/shared/puzzle/",
    "apps/desktop/src/renderer/shared/ui/puzzle-motion.ts","apps/ios/Tests/puzzle-vectors.json",
    "apps/ios/App/Design/PuzzleGlyph.swift","apps/ios/App/Design/ActivityLead.swift","README.md"]}
    """#
    private static let skills = #"""
    {"skills":[{"id":"zeros-ui","name":"zeros-ui","description":"Zeros design system"},
    {"id":"zeros-workspaces","name":"zeros-workspaces","description":"Local and Cloud workspaces"}]}
    """#
    private static let open = #"""
    {"pullRequests":[{"number":1604,"title":"Bottom bar on iPad","isDraft":false},
    {"number":1611,"title":"Icons in the menu","isDraft":false}]}
    """#
    private static let merged = #"{"result":[{"number":1602,"title":"Icons on Home","state":"merged"}]}"#

    private static let workspace: CloudWorkspaceDocument = {
        let fields = #"""
        {"id":"44444444-4444-4444-8444-444444444444",
         "organizationId":"22222222-2222-4222-8222-222222222222","name":"sample",
         "repository":"zeros/zeros","branch":"icons","baseBranch":"main","state":"ready",
         "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","placement":"cloud","version":2,
         "capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,"files":true,"git":true,
                         "agents":["claude"]}}
        """#
        return try! JSONDecoder().decode(CloudWorkspaceDocument.self, from: Data(fields.utf8))
    }()
}
#endif
