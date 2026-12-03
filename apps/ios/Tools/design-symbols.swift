// Run from apps/ios: swift Tools/design-symbols.swift
import CoreGraphics
import Foundation

// Original centerlines on a 24 pt grid. A single point draws a ring.
let drawings: [String: [[Int]]] = [
    "workspaces": [[3,8,12,3,21,8,12,13,3,8],[3,13,12,18,21,13],[3,17,12,22,21,17]],
    "new-agent": [[13,5,5,5,5,19,18,19,18,14],[10,14,11,10,18,3,21,6,14,13,10,14],[16,5,19,8]],
    "starting": [[4,16,4,9,9,4,16,4],[10,9,17,12,10,16,10,9]],
    "running": [[3,13,7,13,10,6,13,18,16,11,21,11]],
    "idle": [[8,6,8,18],[16,6,16,18]],
    "stopped": [[6,6,18,6,18,18,6,18,6,6]],
    "failed": [[12,3,22,20,2,20,12,3],[12,9,12,13],[12,16,12,17]],
    "archived": [[3,5,21,5,21,9,3,9,3,5],[5,10,5,19,19,19,19,10],[10,13,14,13]],
    "working": [[4,16,4,8,8,4,16,4],[20,8,20,16,16,20,8,20],[10,8,16,12,10,16,10,8]],
    "needs-input": [[3,4,21,4,21,16,11,16,5,21,5,16,3,16,3,4],[8,10,16,10]],
    "finished": [[4,12,10,18,21,6]],
    "agent-failed": [[3,4,21,4,21,16,11,16,5,21,5,16,3,16,3,4],[9,7,15,13],[15,7,9,13]],
    "pr-open": [[6,4],[6,19],[17,19],[6,7,6,16],[17,16,17,10,13,6,11,6],[14,3,11,6,14,9]],
    "pr-draft": [[6,4],[6,19],[17,19],[6,7,6,16],[17,14,17,13],[16,10,15,9],[13,7,12,6]],
    "pr-merged": [[6,4],[6,19],[18,5],[6,7,6,16],[18,8,17,11,14,13,7,13]],
    "pr-closed": [[6,4],[6,19],[6,7,6,16],[12,8,20,16],[20,8,12,16]],
    "tool-read": [[5,3,15,3,19,7,19,21,5,21,5,3],[14,4,14,8,18,8],[9,12,15,12],[9,16,14,16]],
    "tool-edit": [[4,20,5,15,17,3,21,7,9,19,4,20],[14,6,18,10]],
    "tool-search": [[15,15,21,21],[10,4,14,5,16,9,16,12,13,16,9,17,5,15,3,11,4,7,7,4,10,4]],
    "tool-terminal": [[3,5,21,5,21,19,3,19,3,5],[7,9,10,12,7,15],[13,15,17,15]],
    "tool-fetch": [[3,5,21,5,21,19,3,19,3,5],[3,9,21,9],[11,12,8,15,11,17],[8,15,16,15]],
    "tool-mcp": [[6,4,6,9],[12,4,12,9],[3,9,15,9,15,13,12,16,6,16,3,13,3,9],[9,16,9,19,11,21,16,21,19,18]],
    "tool-subagent": [[5,5],[5,19],[18,12],[5,8,5,16],[5,10,8,12,15,12]],
    "tool-thinking": [[4,12,4,8,7,4,16,4,20,8,20,12,16,16,9,16],[7,18,6,19],[3,21,2,22],[9,10,9,11],[14,10,14,11]]
]

func svgPath(_ path: CGPath) -> String {
    var s = ""
    path.applyWithBlock { element in
        let e = element.pointee
        func p(_ i: Int) -> String {
            String(format: "%.2f %.2f", e.points[i].x, e.points[i].y)
        }
        switch e.type {
        case .moveToPoint: s += "M" + p(0)
        case .addLineToPoint: s += "L" + p(0)
        case .addQuadCurveToPoint: s += "Q" + p(0) + " " + p(1)
        case .addCurveToPoint: s += "C" + p(0) + " " + p(1) + " " + p(2)
        case .closeSubpath: s += "Z"
        @unknown default: preconditionFailure()
        }
    }
    return s
}

let weights = ["Ultralight", "Thin", "Light", "Regular", "Medium", "Semibold", "Bold", "Heavy", "Black"]
let sizes = ["S", "M", "L"]
for (name, lines) in drawings {
    var guides = "", masters = ""
    for (i, size) in sizes.enumerated() {
        let top = 100 + i * 200
        guides += """
        <line id="Capline-\(size)" x1="0" x2="2000" y1="\(top)" y2="\(top)"/>
        <line id="Baseline-\(size)" x1="0" x2="2000" y1="\(top+100)" y2="\(top+100)"/>

        """
        for (j, weight) in weights.enumerated() {
            let width = [0.9,1.12,1.4,1.7,1.85,2.1,2.35,2.65,2.9][j]
            let paths = lines.map { pairs -> String in
                let center = CGMutablePath()
                if pairs.count == 2 {
                    center.addEllipse(in: CGRect(x: Double(pairs[0]) - 1.9, y: Double(pairs[1]) - 1.9, width: 3.8, height: 3.8))
                } else {
                    center.move(to: CGPoint(x: pairs[0], y: pairs[1]))
                    for k in stride(from: 2, to: pairs.count, by: 2) {
                        center.addLine(to: CGPoint(x: pairs[k], y: pairs[k+1]))
                    }
                    if pairs.prefix(2).elementsEqual(pairs.suffix(2)) { center.closeSubpath() }
                }
                let outline = center.copy(strokingWithWidth: width, lineCap: .round, lineJoin: .round, miterLimit: 2)
                var transform = CGAffineTransform(scaleX: 4, y: 4)
                return svgPath(outline.copy(using: &transform)!)
            }.joined()
            masters += "<g id=\"\(weight)-\(size)\" transform=\"translate(\(100+j*200) \(top))\"><path class=\"hierarchical-0:primary\" d=\"\(paths)\"/></g>\n"
        }
    }
    let svg = """
    <svg xmlns="http://www.w3.org/2000/svg" width="2000" height="700" viewBox="0 0 2000 700">
    <g id="Notes"><text id="template-version">Template v.2.0</text></g>
    <g id="Guides">\(guides)</g>
    <g id="Symbols">\(masters)</g>
    </svg>
    """
    let dir = URL(fileURLWithPath: "App/Assets.xcassets/z-\(name).symbolset")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try (svg + "\n").write(to: dir.appendingPathComponent("glyph.svg"), atomically: true, encoding: .utf8)
    try """
    {"info":{"author":"xcode","version":1},"symbols":[{"filename":"glyph.svg","idiom":"universal"}]}

    """.write(to: dir.appendingPathComponent("Contents.json"), atomically: true, encoding: .utf8)
}
