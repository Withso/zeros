import SwiftUI
import UIKit

/// Apple's button for the bar with Apple's menu, whose submenus stay open while you choose: SwiftUI's own menu folds a
/// submenu after every choice. An action stays with `.keepsMenuPresented`, and every menu in it needs an identifier.
struct StayingMenu<Choices: Equatable>: UIViewRepresentable {
    let title: String
    let image: String
    /// What the menu shows. It is made again when this changes, also while it is open.
    let choices: Choices
    let menu: (Choices) -> UIMenu

    final class Shown { var choices: Choices? }

    func makeCoordinator() -> Shown { Shown() }

    func makeUIView(context: Context) -> StayingMenuButton {
        var look = UIButton.Configuration.plain()
        look.image = UIImage(named: image)
        look.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(textStyle: .body, scale: .large)
        look.baseForegroundColor = UIColor(ZerosColor.ink)
        look.contentInsets = .zero
        let button = StayingMenuButton(configuration: look)
        button.accessibilityLabel = title
        button.showsMenuAsPrimaryAction = true
        button.preferredMenuElementOrder = .fixed
        return button
    }

    func updateUIView(_ button: StayingMenuButton, context: Context) {
        guard context.coordinator.choices != choices else { return }
        context.coordinator.choices = choices
        button.show(menu(choices))
    }
}

final class StayingMenuButton: UIButton {
    private var isOpen = false
    /// The menu for the next time, made while this one is open.
    private var newest: UIMenu?
    private var afterDismissal: (@MainActor () -> Void)?

    /// A deferred submenu can lead straight to a sheet. Let UIKit finish the menu transition first.
    func dismissMenu(then open: @escaping @MainActor () -> Void) {
        guard afterDismissal == nil else { return }
        guard isOpen, let interaction = contextMenuInteraction else {
            contextMenuInteraction?.dismissMenu()
            open()
            return
        }
        afterDismissal = open
        // Finish resolving the deferred children before asking UIKit to close the menu.
        Task { @MainActor [weak self] in
            guard self?.afterDismissal != nil else { return }
            interaction.dismissMenu()
        }
    }

    func show(_ next: UIMenu) {
        guard isOpen else { return menu = next }
        // Given to the button now, it would fold the submenu.
        newest = next
        guard afterDismissal == nil else { return }
        contextMenuInteraction?.updateVisibleMenu { next.first($0.identifier) ?? $0 }
    }

    override func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                         willDisplayMenuFor configuration: UIContextMenuConfiguration,
                                         animator: (any UIContextMenuInteractionAnimating)?) {
        super.contextMenuInteraction(interaction, willDisplayMenuFor: configuration, animator: animator)
        isOpen = true
    }

    override func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                         willEndFor configuration: UIContextMenuConfiguration,
                                         animator: (any UIContextMenuInteractionAnimating)?) {
        super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
        isOpen = false
        if let newest { menu = newest }
        newest = nil
        if let open = afterDismissal {
            afterDismissal = nil
            if let animator { animator.addCompletion { open() } } else { open() }
        }
    }
}

private extension UIMenu {
    /// Itself or the menu in it with this identifier.
    func first(_ identifier: UIMenu.Identifier) -> UIMenu? {
        if self.identifier == identifier { return self }
        return children.lazy.compactMap { ($0 as? UIMenu)?.first(identifier) }.first
    }
}
