#if DEBUG
    import SwiftUI

    struct DesignGallery: View {
        private enum Page: String, CaseIterable {
            case activity = "Activity"
            case symbols = "Symbols"
            case colors = "Colors"
            case type = "Typography"
            case volume = "500 workspaces"
        }
        @State private var page: Page =
            ProcessInfo.processInfo.arguments.contains("-gallery-type") ? .type : .activity
        @State private var working = true
        @State private var workspace = ProcessInfo.processInfo.arguments.contains(
            "-gallery-workspace")
        @State private var tab = ZerosTab.workspaces
        @State private var action: String?
        @State private var compact = false
        @State private var weight = 3
        @State private var symbolScale = 1
        private let metrics = ZerosMetrics()
        private let seed = PuzzleGlyph.workspaceSeed(repositorySlug: "zeros", branch: "main")
        private let weights: [(String, Font.Weight)] = [
            ("Ultralight", .ultraLight), ("Thin", .thin), ("Light", .light),
            ("Regular", .regular), ("Medium", .medium), ("Semibold", .semibold), ("Bold", .bold),
            ("Heavy", .heavy),
            ("Black", .black),
        ]

        var body: some View {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    Text("Zeros").font(ZerosType.meta).foregroundStyle(ZerosColor.secondary)
                    HStack(alignment: .firstTextBaseline) {
                        Text("Design gallery").font(ZerosType.screenTitle).accessibilityAddTraits(
                            .isHeader)
                        Spacer(minLength: 4)
                        Menu {
                            ForEach(Page.allCases, id: \.self) { section in
                                Button(section.rawValue) { page = section }
                            }
                        } label: {
                            Image(systemName: "ellipsis").frame(width: 44, height: 44).background(
                                ZerosColor.surface, in: Circle())
                        }.accessibilityLabel("Gallery sections")
                    }
                    if tab == .search {
                        heading("Search")
                        Text("Search is a navigation destination.").font(ZerosType.body)
                    } else {
                        switch page {
                        case .activity: activity
                        case .symbols: symbols
                        case .colors: colors
                        case .type: typography
                        case .volume:
                            heading("500 workspaces")
                            ForEach(0..<500, id: \.self) { i in
                                specimen(
                                    "Workspace \(i + 1)",
                                    meta: "repository-with-a-long-name-for-layout-testing",
                                    lead: .init(
                                        subject: .workspace(seed: "fixture/\(i)"),
                                        working: i % 3 == 0))
                            }
                        }
                    }
                }
                .padding(.horizontal, metrics.margin)
                .padding(.vertical, metrics.margin)
            }
            .onScrollGeometryChange(for: Bool.self) { g in
                g.contentOffset.y + g.contentInsets.top > 56
            } action: { _, next in
                compact = next
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ZerosBottomBar(tab: $tab, context: workspace ? .workspace : .home, compact: compact)
                {
                    action = $0.actionLabel
                }
                .padding(.horizontal, metrics.margin)
                .padding(.vertical, 8)
            }
            .foregroundStyle(ZerosColor.ink).background(ZerosColor.canvas)
            .sheet(isPresented: Binding(get: { action != nil }, set: { if !$0 { action = nil } })) {
                VStack(spacing: metrics.margin) {
                    Text(action ?? "").font(ZerosType.rowTitle)
                    Button("Done") { action = nil }.frame(minHeight: 44)
                }.presentationDetents([.medium])
            }
        }

        private func heading(_ text: String) -> some View {
            Text(text).font(ZerosType.meta).foregroundStyle(ZerosColor.secondary)
                .padding(.top, metrics.sectionGap).padding(.bottom, metrics.itemGap)
                .accessibilityAddTraits(
                    .isHeader)
        }

        @ViewBuilder private var activity: some View {
            Button {
                working.toggle()
            } label: {
                HStack {
                    Text("Animate working rows")
                    Spacer()
                    Toggle("", isOn: .constant(working)).labelsHidden()
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Animate working rows")
            .accessibilityValue(working ? "On" : "Off")
            .accessibilityAddTraits(.isToggle)
            heading("Workspace activity")
            specimen(
                "Refine the command menu", meta: "studio",
                lead: .init(subject: .workspace(seed: "studio/feat/command-menu"), working: working)
            )
            specimen(
                "Tune canvas hit targets", meta: "zeros",
                lead: .init(subject: .workspace(seed: seed), working: working))
            specimen(
                "Update the release notes", meta: "studio",
                lead: .init(subject: .workspace(seed: "studio/docs")))
            specimen(
                "Choose a release target", meta: "runtime",
                lead: .init(
                    subject: .workspace(seed: "runtime/fix"), working: true, mark: .attention))
            heading("Session activity")
            specimen(
                "Implement the change", meta: "Codex",
                lead: .init(subject: .session(id: "session-A"), working: working)
            )
            specimen(
                "Review the result", meta: "Claude",
                lead: .init(subject: .session(id: "session-B"), mark: .done))
            specimen(
                "Check the build", meta: "Cursor",
                lead: .init(subject: .session(id: "session-C"), mark: .failed))
            Button("Workspace context") { workspace.toggle() }.frame(minHeight: 44)
                .accessibilityValue(workspace ? "Inside workspace" : "Home")
            heading("Loader family")
            ForEach([LoaderStyle.agent, .stream, .glass], id: \.self) { style in
                HStack {
                    PuzzleGlyph(seed: "loader", working: working, style: style)
                    Text(style == .agent ? "Agent" : style == .stream ? "Stream" : "Glass")
                }.frame(minHeight: 44)
            }
        }

        private func specimen(_ title: String, meta: String, lead: ActivityLead) -> some View {
            HStack(spacing: metrics.glyphGap) {
                lead
                VStack(alignment: .leading, spacing: metrics.detailGap) {
                    Text(title).font(ZerosType.rowTitle).lineLimit(1)
                    Text(meta).font(ZerosType.meta).foregroundStyle(ZerosColor.secondary).lineLimit(
                        1)
                }
            }
            .padding(.vertical, metrics.rowPadding)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(title), \(lead.stateLabel), \(meta)")
        }

        @ViewBuilder private var symbols: some View {
            heading("Symbol specimens")
            Picker("Weight", selection: $weight) {
                ForEach(weights.indices, id: \.self) { i in Text(weights[i].0).tag(i) }
            }.pickerStyle(.menu)
            Picker("Scale", selection: $symbolScale) {
                ForEach(["Small", "Medium", "Large"].indices, id: \.self) { i in
                    Text(["Small", "Medium", "Large"][i]).tag(i)
                }
            }.pickerStyle(.segmented)
            ForEach(DomainGlyph.allCases, id: \.self) { icon in
                Label {
                    Text(icon.label)
                } icon: {
                    icon.image.font(.body.weight(weights[weight].1))
                        .imageScale([.small, .medium, .large][symbolScale]).symbolRenderingMode(
                            .hierarchical)
                }.frame(minHeight: 44)
            }
        }

        @ViewBuilder private var colors: some View {
            heading("Text on canvas · AA")
            ForEach(
                [
                    "fg1", "fg2", "fg3", "accent-text", "green-text", "red-text", "yellow-text",
                    "orange-text",
                    "violet-text",
                ], id: \.self
            ) { name in
                Text(name).font(ZerosType.meta).foregroundStyle(Color(name)).frame(minHeight: 44)
            }
            heading("Change counts")
            HStack {
                Text("+128").foregroundStyle(ZerosColor.additionText)
                Text("−34").foregroundStyle(ZerosColor.deletionText)
            }.font(ZerosType.code).monospacedDigit()
            heading("Semantic pairs")
            ForEach(["red", "green", "yellow", "violet", "accent"], id: \.self) { hue in
                Text(hue.capitalized).font(ZerosType.meta)
                    .foregroundStyle(Color(hue + "-on-bg"))
                    .padding(.horizontal, metrics.glyphGap).padding(.vertical, metrics.detailGap)
                    .background(Color(hue + "-bg"), in: Capsule())
                    .padding(.vertical, metrics.detailGap)
            }
            heading("Surfaces and accents")
            ForEach(
                [
                    "bg1", "bg2", "bg3", "bg4", "bg5", "border1", "border2", "border3", "border4",
                    "accent", "accent-fg", "accent-bg-hover", "accent-solid", "accent-solid-fg",
                    "diff-addition", "diff-deletion",
                ], id: \.self
            ) { name in
                HStack(spacing: metrics.glyphGap) {
                    RoundedRectangle(cornerRadius: 4).fill(Color(name)).frame(width: 28, height: 20)
                    Text(name).font(ZerosType.meta)
                }.frame(minHeight: 44)
            }
        }

        @ViewBuilder private var typography: some View {
            heading("Row title comparison")
            ForEach([false, true], id: \.self) { medium in
                VStack(alignment: .leading, spacing: metrics.detailGap) {
                    Text("Refine the command menu")
                        .font(medium ? ZerosType.rowTitle.weight(.medium) : ZerosType.rowTitle)
                    Text(medium ? "Body medium" : "Body regular · selected")
                        .font(ZerosType.meta).foregroundStyle(ZerosColor.secondary)
                }.padding(.vertical, metrics.rowPadding)
            }
            heading("Type scale")
            ForEach(
                [
                    "Screen title", "Row title", "Body", "Metadata", "Caption", "feature/workspace",
                    "6cf98aa",
                ].indices,
                id: \.self
            ) { i in
                Text(
                    [
                        "Screen title", "Row title", "Body", "Metadata", "Caption",
                        "feature/workspace",
                        "6cf98aa",
                    ][i]
                )
                .font(
                    [
                        ZerosType.screenTitle, ZerosType.rowTitle, ZerosType.body, ZerosType.meta,
                        ZerosType.caption, ZerosType.branch, ZerosType.code,
                    ][i]
                )
                .padding(.vertical, metrics.itemGap)
            }
        }
    }
#endif
