import XCTest

extension XCUIAccessibilityAuditIssue {
    /// iOS 27's audit fails words on glass for their contrast, also light grey (235) on dark grey (51), which is 10:1.
    /// There the element's own picture decides.
    @MainActor var readsWellOnGlass: Bool {
        guard #available(iOS 27, *), auditType == .contrast, let element,
              [.button, .staticText].contains(element.elementType) else { return false }
        return element.readsWellOnGlass
    }
}

extension XCUIElement {
    /// The lightest grey in its middle and the one it stands on, both from 0 to 255.
    @MainActor func middleGreys(side: CGFloat = 20) -> (ink: Int, ground: Int) {
        let image = screenshot().image
        let middle = CGRect(x: (image.size.width - side) / 2, y: (image.size.height - side) / 2, width: side, height: side)
            .applying(CGAffineTransform(scaleX: image.scale, y: image.scale))
        guard let picture = image.cgImage?.cropping(to: middle) else { return (0, 0) }
        let width = picture.width, height = picture.height
        var greys = [UInt8](repeating: 0, count: width * height)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                      space: CGColorSpace(name: CGColorSpace.genericGrayGamma2_2)!, bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(picture, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        greys.sort()
        return (Int(greys.last ?? 0), greys.isEmpty ? 0 : Int(greys[greys.count / 2]))
    }

    /// Its lightest grey, the words, against its most common one, the glass: at least 4.5 to 1.
    @MainActor var readsWellOnGlass: Bool {
        guard let picture = screenshot().image.cgImage else { return false }
        let width = picture.width, height = picture.height
        var greys = [UInt8](repeating: 0, count: width * height)
        greys.withUnsafeMutableBytes { bytes in
            let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                    space: CGColorSpace(name: CGColorSpace.genericGrayGamma2_2)!,
                                    bitmapInfo: CGImageAlphaInfo.none.rawValue)
            context?.draw(picture, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        var counts = [Int](repeating: 0, count: 256)
        for grey in greys { counts[Int(grey)] += 1 }
        // On a wide bar a short word is less than a hundredth of the picture; a stray light pixel is much less.
        var above = 0
        guard let glass = counts.indices.max(by: { counts[$0] < counts[$1] }),
              let words = counts.indices.reversed().first(where: { above += counts[$0]; return above * 1000 > greys.count })
        else { return false }
        func light(_ grey: Int) -> Double { pow(Double(grey) / 255, 2.2) }
        return (light(words) + 0.05) / (light(glass) + 0.05) >= 4.5
    }
}
