import Foundation
import ZerosCore

/// The pictures of a step: in the row itself, or as a file in the workspace.
nonisolated enum SessionPictures {
    /// The step draws a picture. That is told by the tool's name, never by words in what it was asked.
    static func isMaking(_ row: SessionRow) -> Bool {
        guard row.kind == "tool", row.toolKind != "execute" else { return false }
        return [row.input["tool"]?.text, row.input["toolName"]?.text, row.title].contains { name in
            name?.localizedCaseInsensitiveContains("image") == true && name?.wholeMatch(of: #/(?i)(?:(?:mcp__)?[\w-]+__)?(?:generate_? ?image|image_?generation|imagegen|generat(?:e|ing) image)/#) != nil
        }
    }

    /// Where a picture that a step made was saved.
    static func path(_ row: SessionRow) -> String? {
        row.output.words("savedPath", "filePath") ?? row.outputValue?.words("filePath", "savedPath")
    }

    static func all(_ row: SessionRow) -> [SessionPicture] {
        let blocks = (row.fields["content"]?.arrayValue ?? []) + (row.fields["rawOutput"]?.arrayValue ?? [])
            + (row.output["content"]?.arrayValue ?? [])
        let path = isMaking(row) ? path(row) : row.input.path
        let name = path.map(SessionStepWords.name) ?? String(localized: "Picture")
        var seen: Set<String> = []
        let data = blocks.compactMap(source).filter { seen.insert($0).inserted }
        if data.isEmpty, let path, ToolFace.isImage(path) {
            return [SessionPicture(id: row.id, name: name, source: .path(path))]
        }
        return data.enumerated().map { index, data in
            SessionPicture(id: index == 0 ? row.id : "\(row.id)-\(index)", name: name, source: .data(data))
        }
    }

    /// `{type: "image", data, mimeType}`, on its own or in a content block; Claude's own has `source: {data, media_type}`.
    private static func source(_ value: CloudJSONValue) -> String? {
        guard let outer = value.objectValue else { return nil }
        let block = outer["type"]?.text == "content" ? outer["content"]?.objectValue ?? [:] : outer
        guard block["type"]?.text == "image" else { return nil }
        let inner = block["source"]?.objectValue ?? block
        guard let data = inner["data"]?.text, !data.isEmpty else { return nil }
        guard !data.hasPrefix("data:"), let type = (inner["mimeType"] ?? inner["media_type"])?.text else { return data }
        return "data:\(type);base64,\(data)"
    }
}
