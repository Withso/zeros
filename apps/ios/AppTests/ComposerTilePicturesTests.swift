import AVFoundation
import Foundation
import Testing
import UIKit
import ZerosCore
@testable import Zeros

/// What the tiles make of real files: small pictures, lengths, and the pictures out of a video.
@MainActor
struct ComposerTilePicturesTests {
    private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)

    init() throws { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

    private func item(_ kind: ComposerItem.Kind, _ type: String) -> ComposerItem {
        ComposerItem(id: "one", kind: kind, name: "Loader.mov", detail: "", mimeType: type, size: 1, file: "one",
                     state: .waiting)
    }

    private func write(_ size: CGSize) throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let picture = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.5) {
            UIColor.orange.setFill()
            $0.fill(CGRect(origin: .zero, size: size))
        }
        try picture.write(to: folder.appending(path: "one"))
    }

    /// Asks as a tile does, again and again, until it is made.
    private func made<Value>(_ value: () -> Value?) async throws -> Value {
        for _ in 0..<500 {
            if let value = value() { return value }
            try await Task.sleep(for: .milliseconds(20))
        }
        return try #require(value())
    }

    @Test func aPhotoIsMadeSmall() async throws {
        let thumbnails = ComposerThumbnails { [folder] _ in folder.appending(path: "one") }
        let photo = item(.photo, "image/jpeg")
        try write(CGSize(width: 4000, height: 3000))
        #expect(thumbnails.picture(for: photo) == nil && thumbnails.canHavePicture(photo))
        #expect(try await made { thumbnails.picture(for: photo) }.size == CGSize(width: 256, height: 192))
        // Drawn on: the file is another one.
        try write(CGSize(width: 1000, height: 1000))
        thumbnails.forget(photo.id)
        #expect(thumbnails.picture(for: photo) == nil)
        #expect(try await made { thumbnails.picture(for: photo) }.size == CGSize(width: 192, height: 192))
    }

    @Test func aPhotoThatCantBeReadHasNone() async throws {
        let thumbnails = ComposerThumbnails { [folder] _ in folder.appending(path: "one") }
        try Data("no picture".utf8).write(to: folder.appending(path: "one"))
        let photo = item(.photo, "image/jpeg")
        #expect(try await made { thumbnails.canHavePicture(photo) ? nil : true })
    }

    @Test func aVideoShowsItsFirstPictureAndItsLength() async throws {
        let thumbnails = ComposerThumbnails { [folder] _ in folder.appending(path: "one") }
        try await ComposerTilesPicture.video(to: folder.appending(path: "one"))
        let video = item(.video, "video/quicktime")
        let picture = try await made { thumbnails.picture(for: video) }
        #expect(picture.size == CGSize(width: 480, height: 320))
        #expect(try abs(#require(thumbnails.duration(for: video)) - 14) < 0.1)
    }

    @Test func aVideosImportantMomentsBecomePictures() async throws {
        try await ComposerTilesPicture.video(to: folder.appending(path: "one"))
        let files = await ComposerFilm.pictures(of: item(.video, "video/quicktime"), at: folder.appending(path: "one"))
        // The first, the change to the other scene, and the last.
        #expect(files.map(\.name)
                == ["Loader-frame-1.jpg", "Loader-frame-2.jpg", "Loader-frame-3.jpg", "Loader-timeline.txt"])
        #expect(files.map(\.mimeType) == ["image/jpeg", "image/jpeg", "image/jpeg", "text/plain"])
        #expect(files.dropLast().allSatisfy { UIImage(data: $0.data)?.size == CGSize(width: 480, height: 320) })
    }

    @Test func aFileThatIsNoVideoGivesNoPictures() async throws {
        try Data("no video".utf8).write(to: folder.appending(path: "one"))
        #expect(await ComposerFilm.pictures(of: item(.video, "video/mp4"), at: folder.appending(path: "one")).isEmpty)
    }
}
