import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
import ZerosCore
@testable import Zeros

@MainActor
struct AttachmentTests {
    /// A synthetic photo with a location, as the camera writes one.
    private func photo(width: Int, height: Int) throws -> Data {
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                             space: CGColorSpaceCreateDeviceRGB(),
                                             bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try #require(context.makeImage())
        let output = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, [
            kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 51.5, kCGImagePropertyGPSLongitude: 0.12],
        ] as CFDictionary)
        #expect(CGImageDestinationFinalize(destination))
        return output as Data
    }

    private func properties(_ data: Data) throws -> [CFString: Any] {
        let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
        return try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
    }

    @Test func aPhotoIsDownscaledAndItsLocationIsNotSent() throws {
        let original = try photo(width: 4032, height: 3024)
        #expect(try properties(original)[kCGImagePropertyGPSDictionary] != nil)
        let (attachment, preview) = try #require(AttachmentImport.image(original, name: "IMG_0412.HEIC", id: "a"))
        #expect(attachment.name == "IMG_0412.jpg" && attachment.mimeType == "image/jpeg")
        guard case .image(let sent, _) = attachment.content else { Issue.record("Expected an image"); return }
        let sentProperties = try properties(sent)
        #expect(sentProperties[kCGImagePropertyGPSDictionary] == nil)
        #expect(sentProperties[kCGImagePropertyPixelWidth] as? Int == AttachmentImport.maxPixels)
        #expect(sentProperties[kCGImagePropertyPixelHeight] as? Int == 1176)
        #expect(try properties(try #require(preview))[kCGImagePropertyPixelWidth] as? Int == 180)
        #expect(AttachmentImport.image(Data("not an image".utf8), name: "x.jpg", id: "b") == nil)
    }

    @Test func onlyUTF8TextFilesAreAttachedAsText() throws {
        let notes = try #require(AttachmentImport.text(Data("# Spec\n".utf8), name: "spec.md", id: "a"))
        #expect(notes.content == .text("# Spec\n") && notes.kind == .text)
        #expect(AttachmentImport.text(Data([0xFF, 0xFE, 0x00]), name: "blob.bin", id: "b") == nil)
        #expect(AttachmentImport.text(Data(count: AttachmentImport.maxTextBytes + 1), name: "big.txt", id: "c") == nil)
    }

    @Test func aFileThatWouldTakeTheMessageOverTheLimitStaysOut() throws {
        let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                               organizationID: "22222222-2222-4222-8222-222222222222",
                               workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")
        let store = ChatStore(key: key, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(), metadata: { _ in nil })
        let half = PromptAttachment.maxRequestBytes / 2
        let first = PromptAttachment(id: "a", name: "a.jpg", content: .image(Data(count: half / 4 * 3), mimeType: "image/jpeg"))
        let second = PromptAttachment(id: "b", name: "b.jpg", content: .image(Data(count: half / 4 * 3), mimeType: "image/jpeg"))
        store.attachments = [DraftAttachment(id: "a", name: "a.jpg", state: .preparing),
                             DraftAttachment(id: "b", name: "b.jpg", state: .preparing)]
        #expect(!store.attachments.contains { $0.canSend })
        store.place(DraftAttachment(id: "a", name: "a.jpg", state: .ready(first)))
        store.place(DraftAttachment(id: "b", name: "b.jpg", state: .ready(second)))
        #expect(store.attachments.map(\.state) == [.ready(first), .wontFit(second)])
        #expect(store.attachments.allSatisfy { $0.canSend })
        // Removing the first lets the second in without importing it again.
        store.removeAttachment("a")
        #expect(store.attachments.map(\.state) == [.ready(second)])
        store.invalidate()
        #expect(store.attachments.isEmpty)
    }

    @Test func theHundredAndFirstAttachmentWaitsInTheComposer() {
        let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                               organizationID: "22222222-2222-4222-8222-222222222222",
                               workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")
        let store = ChatStore(key: key, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(), metadata: { _ in nil })
        func add(_ index: Int) -> PromptAttachment {
            let file = PromptAttachment(id: "\(index)", name: "\(index).txt", content: .text("x"))
            store.attachments.append(DraftAttachment(id: file.id, name: file.name, state: .preparing))
            store.place(DraftAttachment(id: file.id, name: file.name, state: .ready(file)))
            return file
        }
        // A first picker session adds 100; a later one adds the 101st.
        let first = (0..<100).map(add)
        #expect(store.attachments.allSatisfy { $0.ready != nil })
        let late = add(100)
        #expect(store.attachments.last?.state == .wontFit(late))
        #expect(store.attachments.compactMap(\.ready).count == PromptAttachment.maxCount)
        store.removeAttachment(first[0].id)
        #expect(store.attachments.last?.state == .ready(late))
    }

    @Test func aFileIsReadOnceThroughOneDescriptorAndNotThroughALink() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let notes = folder.appending(path: "notes.md")
        try Data("# Notes\n".utf8).write(to: notes)
        #expect(AttachmentImport.read(notes, limit: 64) == .data(Data("# Notes\n".utf8)))
        #expect(AttachmentImport.read(notes, limit: 4) == .tooLarge)
        let link = folder.appending(path: "link.md")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: notes)
        #expect(AttachmentImport.read(link, limit: 64) == .failed)
        #expect(AttachmentImport.read(folder, limit: 64) == .failed)
        let imported = AttachmentImport.file(notes, id: "n")
        #expect(imported.ready?.content == .text("# Notes\n"))
    }
}
