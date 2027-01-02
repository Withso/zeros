import SwiftUI
import UIKit
import ZerosCore

struct NewSessionStartPicker: View {
    let store: NewSessionStartStore
    private let configured: String?
    private var defaultBranch: String? { configured ?? store[key]?.branches.value?.reportedDefault }
    let allowPullRequests: Bool
    let allowTarget: Bool
    let targetOnly: Bool
    private let requiresSource: Bool
    let pick: (NewSessionStart) -> Void
    @State private var selection: NewSessionStart
    @State private var pulls: Bool
    @State private var search = ""
    @State private var targetSearch = ""
    @State private var targetShown = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    init(store: WorkspaceStore, repository: String, projectID: String?, defaultBranch: String?,
         selected: String?, repositoryID: String? = nil, current: NewSessionStart? = nil, allowPullRequests: Bool,
         allowTarget: Bool = true, targetOnly: Bool = false, requiresSource: Bool = false,
         pick: @escaping (NewSessionStart) -> Void) {
        let key = NewSessionStart.Scope(organizationID: store.owner.organizationID, projectID: projectID, repository: repository,
                                        repositoryID: repositoryID)
        let start = current.flatMap { $0.scope == key ? $0 : nil } ?? NewSessionStart(scope: key, selected: selected)
        self.store = store.starts
        self.configured = defaultBranch
        self.allowPullRequests = allowPullRequests
        self.allowTarget = allowTarget
        self.targetOnly = targetOnly
        self.requiresSource = requiresSource
        self.pick = pick
        _selection = State(initialValue: start)
        _pulls = State(initialValue: allowPullRequests && start.pullNumber != nil && start.missingBranch == nil)
    }

    private var key: NewSessionStart.Scope { selection.scope }

    var body: some View {
        SessionSheet(title: targetOnly ? String(localized: "Merge into") : String(localized: "Start from"), detents: [.large]) {
            VStack(spacing: 12) {
                if allowPullRequests {
                    Picker("Start from", selection: $pulls) {
                        Text("Branches").tag(false)
                        Text("Pull requests").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .frame(minHeight: 44)
                    .padding(.horizontal, 16)
                }
                StartSearch(text: targetOnly ? $targetSearch : $search, target: targetOnly)
                    .padding(.horizontal, 16)
                if pulls {
                    requests
                } else {
                    branches(target: targetOnly)
                }
            }
            .overlay { unreadLine(pulls: pulls) }
            .navigationSubtitle(Text(verbatim: key.repository.repositoryName))
            .navigationDestination(isPresented: $targetShown) {
                VStack(spacing: 12) {
                    StartSearch(text: $targetSearch, target: true).padding(.horizontal, 16)
                    branches(target: true)
                }
                .overlay { unreadLine(pulls: false) }
                .navigationTitle("Merge into")
                .navigationSubtitle(Text(verbatim: key.repository.repositoryName))
                .navigationBarTitleDisplayMode(.inline)
            }
            .onChange(of: pulls) { search = "" }
        }
        .task(id: pulls) { await store.load(key, pulls: pulls) }
    }

    @ViewBuilder private func branches(target: Bool) -> some View {
        let resource = store[key]?.branches
        let query = target ? targetSearch : search
        if let page = resource?.value {
            let names = page.matches(query, defaultBranch: defaultBranch, allowTyped: resource?.missed != true)
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(names, id: \.self) { name in
                        branch(name, target: target)
                    }
                    if names.isEmpty, resource?.failed != true { empty("No branch found.") }
                    if resource?.failed == true { retry(pulls: false) }
                }
            }
            .scrollDismissesKeyboard(.immediately)
            if !target, allowTarget, query.isEmpty, !names.isEmpty, resource?.failed != true {
                targetRow
            }
        } else if unread(pulls: false) {
            Color.clear
        } else {
            loading
        }
    }

    private func branch(_ name: String, target: Bool) -> some View {
        let chosen = target ? selection.target(defaultBranch: defaultBranch) == name
            : selection.pullNumber == nil && (selection.branch ?? defaultBranch) == name
        return Button {
            if target {
                selection = selection.merging(into: name)
                // Repair commits the target together with the replacement source.
                if !requiresSource { pick(selection) }
                if targetOnly { dismiss() } else { targetShown = false }
            } else {
                pick(selection.choosing(name).inheriting(defaultBranch))
                dismiss()
            }
        } label: {
            HStack(spacing: typeSize.isAccessibilitySize ? 6 : 14) {
                Text(verbatim: name).truncationMode(.middle)
                    .allowsTightening(true).minimumScaleFactor(typeSize.isAccessibilitySize ? 0.6 : 1)
                Spacer(minLength: 0)
                if name == defaultBranch {
                    Text("Default").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                        .minimumScaleFactor(0.75)
                }
                PickerCheck(selected: chosen)
            }
            .startRow()
        }
        .buttonStyle(.plain)
        .disabled(!key.accepts(name) || (target && selection.pullNumber != nil && name == selection.branch))
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityIdentifier((target ? "target-" : "branch-") + name)
    }

    private var targetRow: some View {
        let value = selection.target(defaultBranch: defaultBranch) ?? String(localized: "Default branch")
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 8))
        return Button {
            targetSearch = ""
            targetShown = true
        } label: {
            HStack(spacing: 8) {
                layout {
                    Text("Merge into").layoutPriority(1)
                    if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
                    Text(verbatim: value).foregroundStyle(ZerosColor.secondary).truncationMode(.middle)
                        .allowsTightening(true).minimumScaleFactor(typeSize.isAccessibilitySize ? 0.6 : 1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.forward").font(.caption).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
            .startRow()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Merge into")
        .accessibilityValue(Text(verbatim: value))
        .accessibilityIdentifier("start-target")
    }

    @ViewBuilder private var requests: some View {
        let resource = store[key]?.pulls
        if let list = resource?.value {
            let matches = list.matches(search)
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(matches) { pull in request(pull) }
                    if list.hasForks {
                        Text("Pull requests from forks aren’t supported yet.")
                            .font(.subheadline).foregroundStyle(ZerosColor.secondary)
                            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                            .padding(.horizontal, 24)
                    } else if matches.isEmpty, resource?.failed != true {
                        empty("No pull request found.")
                    }
                    if resource?.failed == true { retry(pulls: true) }
                }
            }
            .scrollDismissesKeyboard(.immediately)
        } else if unread(pulls: true) {
            Color.clear
        } else {
            loading
        }
    }

    private func request(_ pull: NewSessionStart.Pull) -> some View {
        let chosen = selection.selects(pull)
        let number = "#\(pull.number)"
        let state = pull.draft ? String(localized: "Draft") : String(localized: "Open")
        let large = typeSize.isAccessibilitySize
        let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 12))
        return Button {
            pick(selection.choosing(pull))
            dismiss()
        } label: {
            HStack(spacing: 12) {
                Image(pull.draft ? "lucide-git-pull-request-draft" : "lucide-git-pull-request")
                    .foregroundStyle(pull.draft ? ZerosColor.secondary : ZerosColor.additionText)
                layout {
                    Text(verbatim: pull.title).lineLimit(large ? 3 : 1).multilineTextAlignment(.leading)
                    if !large { Spacer(minLength: 0) }
                    Text(verbatim: number).font(.subheadline).foregroundStyle(ZerosColor.secondary).layoutPriority(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                PickerCheck(selected: chosen)
            }
            .startRow()
        }
        .buttonStyle(.plain)
        .disabled(selection.destination == pull.head)
        .accessibilityLabel(Text(verbatim: [state, pull.title, number].joined(separator: ", ")))
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityIdentifier("start-pull-\(pull.number)")
    }

    private func empty(_ message: LocalizedStringKey) -> some View {
        Text(message).foregroundStyle(ZerosColor.secondary).padding(.top, 52)
    }

    /// Nothing could be read, so there is no list for the line to stand under.
    private func unread(pulls: Bool) -> Bool {
        let resource = store[key]
        if pulls { return resource?.pulls.value == nil && (resource?.pulls.failed == true || resource?.denied == true) }
        return resource?.branches.value == nil && (resource?.branches.failed == true || resource?.denied == true)
    }

    /// Over the whole sheet, so that it stands as high as in every other one.
    @ViewBuilder private func unreadLine(pulls: Bool) -> some View {
        if unread(pulls: pulls) {
            QuietScreen(line: Self.unreadWords(pulls: pulls), button: "Try again") {
                Task { await store.load(key, pulls: pulls) }
            }
        }
    }

    private static func unreadWords(pulls: Bool) -> LocalizedStringKey {
        pulls ? "Couldn’t load pull requests." : "Couldn’t load branches."
    }

    /// Under the names that are there.
    private func retry(pulls: Bool) -> some View {
        VStack(spacing: 14) {
            Text(Self.unreadWords(pulls: pulls)).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
            QuietButton(title: "Try again", busy: false) { Task { await store.load(key, pulls: pulls) } }.quietGlass()
        }
        .frame(maxWidth: .infinity).padding(.vertical, 14)
    }

    private var loading: some View {
        Text("Loading…").foregroundStyle(ZerosColor.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private extension View {
    func startRow() -> some View {
        font(.body).foregroundStyle(ZerosColor.ink).lineLimit(1)
            .padding(.vertical, 6).padding(.horizontal, 24)
            .frame(maxWidth: .infinity, minHeight: 48).contentShape(.rect)
    }
}

private struct StartSearch: UIViewRepresentable {
    @Binding var text: String
    let target: Bool

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UISearchTextField, context: Context) -> CGSize? {
        let intrinsic = uiView.intrinsicContentSize
        return CGSize(width: proposal.width ?? intrinsic.width,
                      height: max(44, intrinsic.height, (uiView.font?.lineHeight ?? 0) + 12))
    }

    func makeUIView(context: Context) -> UISearchTextField {
        let field = UISearchTextField(frame: .zero)
        let prompt = String(localized: "Search by name")
        field.accessibilityIdentifier = target ? "merge-search" : "start-search"
        field.accessibilityTraits.insert(.searchField)
        field.accessibilityLabel = prompt
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.returnKeyType = .search
        field.clearButtonMode = .whileEditing
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        let ink = UIColor(ZerosColor.secondary)
        field.attributedPlaceholder = NSAttributedString(string: prompt, attributes: [.foregroundColor: ink])
        field.leftView?.tintColor = ink
        field.addAction(UIAction { [weak field] _ in text = field?.text ?? "" }, for: .editingChanged)
        field.addAction(UIAction { [weak field] _ in field?.resignFirstResponder() }, for: .editingDidEndOnExit)
        return field
    }

    func updateUIView(_ field: UISearchTextField, context: Context) {
        if field.text != text { field.text = text }
    }
}
