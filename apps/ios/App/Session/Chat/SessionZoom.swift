import SwiftUI
import UIKit

/// A picture as large as the screen lets it be. Pinching and a double tap bring it closer.
struct SessionZoom: UIViewRepresentable {
    let image: UIImage
    let name: String
    /// Going to the next picture brings this one back to its first size.
    let isShown: Bool
    let tap: () -> Void

    func makeUIView(context: Context) -> SessionZoomView { SessionZoomView(frame: .zero) }

    func updateUIView(_ view: SessionZoomView, context: Context) {
        view.tap = tap
        view.show(image, named: name)
        if !isShown { view.rest() }
    }
}

final class SessionZoomView: UIScrollView, UIScrollViewDelegate {
    var tap: () -> Void = {}
    private let picture = UIImageView()
    /// The size the picture was last laid out for.
    private var laidOut = CGSize.zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        contentInsetAdjustmentBehavior = .never
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        bouncesZoom = true
        backgroundColor = .clear
        picture.isAccessibilityElement = true
        picture.accessibilityTraits = .image
        picture.accessibilityIdentifier = "viewer-picture"
        addSubview(picture)
        let twice = UITapGestureRecognizer(target: self, action: #selector(tappedTwice))
        twice.numberOfTapsRequired = 2
        let once = UITapGestureRecognizer(target: self, action: #selector(tappedOnce))
        once.require(toFail: twice)
        addGestureRecognizer(twice)
        addGestureRecognizer(once)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("Never in a nib") }

    func show(_ image: UIImage, named name: String) {
        picture.accessibilityLabel = name
        guard picture.image !== image else { return }
        // A sharper copy of the same picture takes its place without a jump.
        let isSharper = picture.image.map { abs($0.size.width / $0.size.height - image.size.width / image.size.height) < 0.02 } ?? false
        picture.image = image
        if !isSharper { laidOut = .zero }
        setNeedsLayout()
    }

    func rest() { if zoomScale > minimumZoomScale { setZoomScale(minimumZoomScale, animated: false) } }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let image = picture.image, bounds.width > 0, bounds.height > 0 else { return }
        if laidOut != bounds.size {
            laidOut = bounds.size
            zoomScale = 1
            let fitted = SessionZoomFit.size(of: image.size, in: bounds.size)
            picture.frame = CGRect(origin: .zero, size: fitted)
            contentSize = fitted
            minimumZoomScale = 1
            maximumZoomScale = SessionZoomFit.closest(image.size, fitted: fitted)
        }
        centre()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

    func scrollViewDidZoom(_ scrollView: UIScrollView) { centre() }

    /// What is smaller than the screen stands in its middle.
    private func centre() {
        let side = max(0, (bounds.width - contentSize.width) / 2), top = max(0, (bounds.height - contentSize.height) / 2)
        let inset = UIEdgeInsets(top: top, left: side, bottom: top, right: side)
        if contentInset != inset { contentInset = inset }
    }

    @objc private func tappedOnce() { tap() }

    @objc private func tappedTwice(_ gesture: UITapGestureRecognizer) {
        guard zoomScale <= minimumZoomScale * 1.01 else { return setZoomScale(minimumZoomScale, animated: true) }
        let scale = min(maximumZoomScale, 2.5), point = gesture.location(in: picture)
        let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
        zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height),
             animated: true)
    }
}

nonisolated enum SessionZoomFit {
    /// The largest size that shows the whole picture.
    static func size(of picture: CGSize, in screen: CGSize) -> CGSize {
        guard picture.width > 0, picture.height > 0 else { return .zero }
        let part = min(screen.width / picture.width, screen.height / picture.height)
        return CGSize(width: picture.width * part, height: picture.height * part)
    }

    /// Until its own pixels are twice as large as the screen's points, and at least three times.
    static func closest(_ picture: CGSize, fitted: CGSize) -> CGFloat {
        fitted.width > 0 ? min(12, max(3, picture.width / fitted.width * 2)) : 3
    }
}
