#if DEBUG
import UIKit
import ZerosCore

extension SessionSample {
    nonisolated static func media(_ name: String) -> SessionSample? {
        switch name {
        case "picture-18": picture
        case "photos-20", "photo-21": photos(3)
        case "photos-20-many": photos(5)
        case "file-22": file
        case "file-asleep": asleep(file)
        case "picture-asleep": asleep(picture)
        default: nil
        }
    }

    /// Frame 18: a picture that the agent made.
    private nonisolated static var picture: SessionSample {
        SessionSample(messages: [
            .user("show me home with the new loader"),
            .tool("Build the app", kind: "execute", input: ["command": "xcodebuild build", "description": "Build the app"], output: "BUILD SUCCEEDED"),
            .tool("Take a picture", kind: "execute", input: ["command": "xcrun simctl io booted screenshot home.png",
                                                             "description": "Take a picture"]),
            .agent("Here is Home with the new loader in the working rows:\n\n![Home with the new loader](home.png)\n\n"
                   + "The row keeps its height, only the mark moves."),
        ], answers: ["file.read home.png": image(SessionSamplePicture.png(width: 1_050, height: 990, look: 0), "home.png")])
    }

    /// Frames 20 and 21: three photos and a file above your words.
    private nonisolated static func photos(_ count: Int) -> SessionSample {
        let names = ["one.png", "two.png", "three.png", "four.png", "five.png"].prefix(count)
        var answers: [String: CloudJSONValue] = [
            "file.read .context/attachments/spacing/spacing.md": ["kind": "text", "path": "spacing.md", "bytes": 26, "content": "# Spacing\n\n- Rows: 12 pt\n"],
        ]
        let sent = names.enumerated().map { index, name -> CloudJSONValue in
            let path = ".context/attachments/photo-\(index)/\(name)"
            answers["file.read " + path] = image(SessionSamplePicture.png(width: 776, height: 940, look: index % 3), path)
            return ["name": .string(name), "mimeType": "image/png", "kind": "image", "size": 48_000, "diskPath": .string(path),
                    "attachmentId": .string("photo-\(index)"),
                    "thumbnailUri": .string(address(SessionSamplePicture.png(width: 276, height: 276, look: index % 3)))]
        }
        let spacing: CloudJSONValue = ["name": "spacing.md", "mimeType": "text/markdown", "kind": "file", "size": 4_096,
                                       "diskPath": ".context/attachments/spacing/spacing.md", "attachmentId": "spacing"]
        let reads = names.map { Message.tool("Read", kind: "read", input: ["file_path": .string($0)]) }
        return SessionSample(messages: [
            .user("here are the three references, the second one is the one I like", ["attachments": .array(sent + [spacing])]),
        ] + reads + [
            .tool("Read", kind: "read", input: ["file_path": "spacing.md"], output: "# Spacing"),
            .agent("Got them. I’ll follow the second one for the bottom bar, and take the distances from your file."),
        ], answers: answers)
    }

    /// Frame 22: a file of the workspace.
    private nonisolated static var file: SessionSample {
        let path = "apps/ios/App/Design/ActivityLead.swift", bytes = CloudJSONValue.integer(Int64(lead.utf8.count))
        return SessionSample(messages: [
            .user("what draws the mark at the start of a row?", ["attachments": [
                ["name": "ActivityLead.swift", "mimeType": "text/x-swift", "kind": "file", "size": bytes, "diskPath": .string(path),
                 "attachmentId": "lead"],
            ]]),
            .agent("[ActivityLead.swift](\(path)) does, with the same pattern as the Mac."),
        ], answers: ["file.read " + path: ["kind": "text", "path": .string(path), "bytes": bytes, "content": .string(lead)]])
    }

    private nonisolated static func asleep(_ sample: SessionSample) -> SessionSample {
        var sample = sample
        sample.workspace["state"] = "stopped"
        return sample
    }

    /// The file word for word as in the frame.
    nonisolated static let lead = """
        import SwiftUI

        /// The mark at the start of a row.
        struct ActivityLead: View {
          let state: WorkspaceState
          @ScaledMetric var glyph = 14

          var body: some View {
            switch state {
            case .working:
              PuzzleGlyph(
                seed: state.seed,
                working: true,
                style: .agent,
                size: glyph)
            case .needsYou:
              Dot(color: .needsYou)
            case .done:
              Dot(color: .done)
            default:
              Dot(color: .quiet, size: 5)
            }
          }
        }

        #Preview {
          ActivityLead(state: .working)
        }

        """

    private nonisolated static func address(_ png: Data) -> String { "data:image/png;base64," + png.base64EncodedString() }

    private nonisolated static func image(_ png: Data, _ path: String) -> CloudJSONValue {
        ["kind": "image", "path": .string(path), "bytes": .integer(Int64(png.count)), "dataUrl": .string(address(png))]
    }
}

/// The frames' stand-in for a screenshot: a phone with four bars on a soft colour.
nonisolated enum SessionSamplePicture {
    private static let looks: [(top: (CGFloat, CGFloat, CGFloat), bottom: (CGFloat, CGFloat, CGFloat))] = [
        ((47, 58, 74), (28, 32, 39)), ((74, 58, 47), (36, 29, 26)), ((51, 67, 47), (27, 33, 26)),
    ]

    /// `width` and `height` in pixels.
    static func png(width: CGFloat, height: CGFloat, look: Int) -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let look = looks[look % looks.count]
        return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { context in
            for line in stride(from: 0, to: height, by: 1) {
                let part = line / height
                color(look.top.0 + (look.bottom.0 - look.top.0) * part, look.top.1 + (look.bottom.1 - look.top.1) * part,
                      look.top.2 + (look.bottom.2 - look.top.2) * part).setFill()
                context.fill(CGRect(x: 0, y: line, width: width, height: 1))
            }
            let phone = CGRect(x: width * 0.18, y: height * 0.16, width: width * 0.64, height: height)
            color(255, 255, 255, 0.16).setFill()
            UIBezierPath(roundedRect: phone.insetBy(dx: -1.5, dy: -1.5), cornerRadius: width / 14 + 1.5).fill()
            color(20, 20, 20).setFill()
            UIBezierPath(roundedRect: phone, cornerRadius: width / 14).fill()
            let thick = height * 0.028
            for (row, part) in [0.36, 0.28, 0.40, 0.24].enumerated() {
                (row == 0 ? color(227, 154, 99, 0.9) : color(138, 138, 138, 0.55)).setFill()
                let bar = CGRect(x: width * 0.26, y: height * (0.32 + 0.15 * CGFloat(row)), width: width * part, height: thick)
                UIBezierPath(roundedRect: bar, cornerRadius: thick / 2).fill()
            }
        }
    }

    private static func color(_ red: CGFloat, _ green: CGFloat, _ blue: CGFloat, _ alpha: CGFloat = 1) -> UIColor {
        UIColor(red: red / 255, green: green / 255, blue: blue / 255, alpha: alpha)
    }
}
#endif
