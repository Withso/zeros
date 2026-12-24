import XCTest

extension XCUIAccessibilityAuditIssue {
    /// iOS 27's audit fails the words on glass buttons for their contrast, also light grey (235) on dark grey (51),
    /// which is 10:1. There the button's own picture decides: its most common grey is the glass, its lightest the words.
    @MainActor var readsWellOnGlass: Bool {
        guard #available(iOS 27, *), auditType == .contrast, let element, element.elementType == .button,
              let picture = element.screenshot().image.cgImage else { return false }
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
        // The words' strokes are a few percent of the picture; a stray light pixel is not.
        var above = 0
        guard let glass = counts.indices.max(by: { counts[$0] < counts[$1] }),
              let words = counts.indices.reversed().first(where: { above += counts[$0]; return above * 100 > greys.count })
        else { return false }
        func light(_ grey: Int) -> Double { pow(Double(grey) / 255, 2.2) }
        return (light(words) + 0.05) / (light(glass) + 0.05) >= 4.5
    }
}
