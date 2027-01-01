import UIKit
import ZerosCore

struct SessionShortcut: Equatable {
    let owner: OrganizationKey
    let workspace: String?
    let title: String

    static func menu(in session: SessionStore) -> [Self] {
        guard session.place == .home, let scope = session.scope, scope.organization() != nil,
              session.native?.unverified != true, !session.identity.missed else { return [] }
        var items = scope.workspaces.shortcutRows.map {
            Self(owner: scope.key, workspace: $0.id, title: $0.title ?? $0.name)
        }
        items.append(Self(owner: scope.key, workspace: nil, title: String(localized: "New session")))
        return items
    }

    var item: UIApplicationShortcutItem {
        var info = ["environment": owner.account.environment, "account": owner.account.accountID,
                    "organization": owner.organizationID]
        info["workspace"] = workspace
        return UIApplicationShortcutItem(type: workspace.map { "workspace." + $0 } ?? "new-session",
            localizedTitle: title,
            localizedSubtitle: nil, icon: .init(systemImageName: workspace == nil ? "plus" : "rectangle.split.1x2"),
            userInfo: info.mapValues { $0 as NSString })
    }

    static func destination(_ item: UIApplicationShortcutItem) -> AppDestination? {
        guard let info = item.userInfo, let environment = info["environment"] as? String,
              let account = info["account"] as? String, let organization = info["organization"] as? String else { return nil }
        let owner = OrganizationKey(account: .init(environment: environment, accountID: account), organizationID: organization)
        if item.type == "new-session", info["workspace"] == nil { return .shortcut(owner, workspace: nil) }
        guard let id = info["workspace"] as? String, UUID(uuidString: id) != nil,
              item.type == "workspace." + id else { return nil }
        return .shortcut(owner, workspace: id)
    }
}

@MainActor final class ShortcutDelegate: NSObject, UIApplicationDelegate {
    static weak var session: SessionStore?

    static func open(_ item: UIApplicationShortcutItem) -> Bool {
        guard let session, let destination = SessionShortcut.destination(item) else { return false }
        session.entries.receive(destination, in: session)
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting scene: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        if let item = options.shortcutItem { _ = Self.open(item) }
        let configuration = UISceneConfiguration(name: nil, sessionRole: scene.role)
        configuration.delegateClass = ShortcutScene.self
        return configuration
    }
}

@MainActor final class ShortcutScene: NSObject {
    @objc func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        completionHandler(ShortcutDelegate.open(shortcutItem))
    }
}

#if os(iOS)
extension ShortcutScene: UIWindowSceneDelegate {}
#endif
