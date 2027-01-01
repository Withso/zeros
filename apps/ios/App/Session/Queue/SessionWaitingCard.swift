import SwiftUI

nonisolated struct SessionWaitingPreview {
    let lines: [String]
    let more: String?

    init(_ messages: [String]) {
        lines = Array(messages.prefix(3))
        let hidden = messages.count - lines.count
        more = hidden > 0 ? String(localized: "\(hidden) more") : nil
    }
}

struct SessionWaitingCard<Action: View, MenuItems: View, Rows: View>: View {
    private let preview: SessionWaitingPreview
    private let reason: String
    private let isError: Bool
    private let moving: Bool
    private let since: Date?
    private let previewLineLimit: Int?
    private let id: String
    private let open: () -> Void
    private let action: Action
    private let menu: MenuItems
    private let openedRows: Rows?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.sessionLoaderMoves) private var moves
    @State private var appeared = Date()

    init(messages: [String], reason: String, isError: Bool = false, moving: Bool = false,
         since: Date? = nil, previewLineLimit: Int? = 1, id: String = "waiting-card",
         expanded: Bool = false, open: @escaping () -> Void,
         @ViewBuilder action: () -> Action = { EmptyView() },
         @ViewBuilder menu: () -> MenuItems = { EmptyView() },
         @ViewBuilder rows: () -> Rows = { EmptyView() }) {
        // Opening replaces the preview with the actual row and its swipe and context actions.
        openedRows = expanded ? rows() : nil
        preview = SessionWaitingPreview(expanded ? [] : messages)
        self.reason = reason
        self.isError = isError
        self.moving = moving
        self.since = since
        self.previewLineLimit = previewLineLimit
        self.id = id
        self.open = open
        self.action = action()
        self.menu = menu()
    }

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 0))
        SessionCard(radius: SessionCardMetrics.smallRadius, spacing: 0, padding: EdgeInsets()) {
            openedRows
            layout {
                Button(action: open) {
                    summary
                        .padding(.vertical, 11).padding(.horizontal, 16)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .contextMenu { menu }
                .accessibilityLabel(Text(verbatim: (preview.lines + [preview.more, reason].compactMap { $0 }).joined(separator: ", ")))
                .accessibilityValue(since.map { Text($0, style: .timer) } ?? (openedRows == nil ? Text("Collapsed") : Text("Expanded")))
                .accessibilityIdentifier(id)
                action
                    .padding(.leading, typeSize.isAccessibilitySize ? 16 : 0)
                    .padding(.trailing, 10)
                    .padding(.bottom, typeSize.isAccessibilitySize ? 12 : 0)
            }
            .geometryGroup()
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(preview.lines.indices, id: \.self) { index in
                Text(verbatim: preview.lines[index])
                    .boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
                    .lineLimit(previewLineLimit).boardLine(.body)
            }
            if let more = preview.more {
                Text(verbatim: more).boardFont(14).foregroundStyle(ZerosColor.secondary).boardLine()
            }
            HStack(spacing: 7) {
                if moving { RunStream(phase: 0, since: moves ? since ?? appeared : nil, side: 12) }
                let line = Text(verbatim: reason).lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                if typeSize.isAccessibilitySize && isError { SessionLargeWords { line } } else { line }
                if let since { Text(since, style: .timer).monospacedDigit().fixedSize() }
            }
            .boardFont(14).boardLine()
            .foregroundStyle(isError ? ZerosColor.deletionText : ZerosColor.secondary)
        }
        .multilineTextAlignment(.leading)
    }
}
