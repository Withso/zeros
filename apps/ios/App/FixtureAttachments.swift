#if DEBUG
import Foundation
import ZerosCore

/// The workspace keeps progress across socket changes.
actor FixtureAttachments {
    private var offsets: [String: Int] = [:]
    private var saved: [String: Int] = [:]
    private var reviews: [String: Data] = [:]

    /// The first message can be read back through the workspace after the local file has been released.
    private var files: [String: (bytes: Data, type: String)] = [:]

    func file(_ path: String) -> (bytes: Data, type: String)? {
        guard let file = files[path], saved[path] == file.bytes.count else { return nil }
        return file
    }

    func reply(_ frame: [String: CloudJSONValue], keepFile: Bool = false) throws -> Data {
        guard case .object(let params) = frame["params"], case .string(let id) = params["attachmentId"],
              case .string(let name) = params["filename"], let mime = params["mimeType"] else { throw ShellError.missingFixture }
        let path = AttachmentPolicy.path(id: id, name: name)
        func answer(_ bytes: Int?, pending: Bool = false, skipped: Bool = false) throws -> Data {
            var reply: [String: CloudJSONValue] = ["id": .string(UUID().uuidString.lowercased()), "source": "engine",
                                                  "timestamp": 1, "requestId": frame["id"] ?? "", "op": "attachment.write"]
            if let bytes {
                var result: [String: CloudJSONValue] = ["bytes": .integer(Int64(bytes)), "mimeType": mime,
                    "relativePath": .string(pending ? "" : path), "absolutePath": .string(pending ? "" : "/workspace/" + path)]
                if pending { result["pending"] = true }
                if skipped { result["skipped"] = true }
                reply["type"] = "WORKSPACE_RESPONSE"
                reply["result"] = .object(result)
            } else {
                reply["type"] = "WORKSPACE_ERROR"
                reply["code"] = "ATTACHMENT_UNAVAILABLE"
            }
            return try JSONEncoder().encode(reply)
        }
        if params["resolve"] == true { return try answer(saved[path], skipped: true) }
        guard case .string(let upload) = params["uploadId"] else { throw ShellError.missingFixture }
        if params["abort"] == true {
            offsets[upload] = nil
            reviews[upload] = nil
            if keepFile, saved[path] == nil { files[path] = nil }
            return try answer(0, pending: true)
        }
        let offset = offsets[upload] ?? 0
        let resume = params["resume"]?.objectValue
        if resume?["probe"] == true {
            if let bytes = saved[path] { return try answer(bytes) }
            return try answer(offset, pending: true)
        }
        guard params["offset"] == .integer(Int64(offset)), case .integer(let total) = params["totalBytes"],
              case .string(let encoded) = resume?["chunk"] ?? params["base64"], let piece = Data(base64Encoded: encoded),
              offset + piece.count <= total else { throw ShellError.missingFixture }
        if FixtureTransport.stopDuringUpload, !piece.isEmpty { FixtureTransport.uploadStopped.withLock { $0 = true } }
        if FixtureTransport.reviews, name == "pr12-ActivityLead.swift-L42.md" { reviews[upload, default: Data()].append(piece) }
        if keepFile, case .string(let type) = mime {
            if offset == 0 { files[path] = (Data(), type) }
            files[path]?.bytes.append(piece)
        }
        let end = offset + piece.count
        if end < total {
            offsets[upload] = end
            return try answer(end, pending: true)
        }
        if let data = reviews.removeValue(forKey: upload) { try FixtureTransport.checkReview(data) }
        offsets[upload] = nil
        saved[path] = end
        return try answer(end)
    }
}
#endif
