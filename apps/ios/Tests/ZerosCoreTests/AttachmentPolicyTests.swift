import Foundation
import Testing
@testable import ZerosCore

/// The expected values come from running the Mac's own attachment-policy.ts.
struct AttachmentPolicyTests {
    @Test(arguments: ["events.jsonl", "report.pdf", "script.sh", "main.ts", "book.epub", "report.docx", "slides.pptx",
                      "scene.obj", "image.png", "video.mov", "unknown.custom", "LICENSE", "file.", "a.so.", "docx",
                      "libssl.so.1.2.x"])
    func aFileGoesUpToFiveHundredMegabytes(_ name: String) {
        #expect(AttachmentPolicy.verdict(name: name, size: 500_000_000) == .allowed)
        #expect(AttachmentPolicy.verdict(name: name, size: 500_000_001) == .tooLarge)
    }

    @Test(arguments: ["files.zip", "files.RAR", "files.tar.gz", "x.ZIP ", ".zip", "package.ipa", "Zeros.app",
                      "package.dmg", "package.pkg", "package.msi", "disk.iso", "program.exe", "program.AppImage",
                      "library.dll", "libssl.so.1.2", "binary.elf", "module.wasm"])
    func archivesInstallersAndProgramsStayBehind(_ name: String) {
        #expect(AttachmentPolicy.verdict(name: name, size: 1) == .notAllowed)
    }

    @Test func theTypeCountsWhenTheNameMisleads() {
        func verdict(_ name: String, _ type: String) -> AttachmentPolicy.Verdict {
            AttachmentPolicy.verdict(name: name, mimeType: type, size: 1)
        }
        #expect(verdict("notes.txt", "application/zip") == .notAllowed)
        #expect(verdict("download", "application/vnd.android.package-archive") == .notAllowed)
        #expect(verdict("data", "application/octet-stream") == .allowed)
        // A document is a zip inside, whatever the sender calls it; another archive type is still one.
        #expect(verdict("report.docx", "application/zip") == .allowed)
        #expect(verdict("report.docx", "Application/ZIP; charset=binary") == .allowed)
        #expect(verdict("book.epub", "application/epub+zip") == .allowed)
        #expect(verdict("report.docx", "application/gzip") == .notAllowed)
    }

    @Test func aRefusedFileHasAName() {
        let kinds = ["a.zip", "A.DMG", "setup.exe", "Zeros.app", "a.pkg", "a.msi", "a.rar", "noextension"]
            .map(AttachmentPolicy.refusedKind)
        #expect(kinds == ["Zip files", "Disk images", "Programs", "Programs", "Installers", "Installers", "These files",
                          "These files"])
    }

    @Test(arguments: [
        ("photo.jpg", "photo.jpg"), ("My Photo (1).jpg", "My_Photo_1_.jpg"), ("a/b/c.txt", "c.txt"),
        ("/", "attachment"), ("", "attachment"), ("..", "attachment"), (".", "attachment"), ("...", "..."),
        ("Résumé ñ.pdf", "R_sum_.pdf"),
        ("日本語.txt", "_.txt"), ("a _b.txt", "a__b.txt"), ("👩‍💻 notes.md", "_notes.md"),
        ("tab\tname.txt", "tab_name.txt"),
        // A slash with an accent behind it is still a slash.
        ("dir/\u{301}x.md", "_x.md"),
        (String(repeating: "x", count: 90) + ".jpeg", String(repeating: "x", count: 75) + ".jpeg"),
        (String(repeating: "y", count: 90), String(repeating: "y", count: 80)),
        ("a." + String(repeating: "z", count: 100), "a." + String(repeating: "z", count: 78)),
        ("." + String(repeating: "q", count: 90), "." + String(repeating: "q", count: 79)),
    ])
    func theSavedNameIsTheMacs(_ name: String, _ saved: String) {
        #expect(AttachmentPolicy.safeName(name) == saved)
        #expect(AttachmentPolicy.path(id: "att-1", name: name) == ".context/attachments/att-1/\(saved)")
    }

    @Test func theReferenceIsTheMacsAndItsPathReadsBack() {
        let photo = AttachmentPolicy.reference(name: "photo.jpg", mimeType: "image/jpeg",
                                               path: "/home/user/zeros/app/photo.jpg")
        #expect(photo == """
        Attached file: "photo.jpg" (image/jpeg)
        Path: "/home/user/zeros/app/photo.jpg"
        Open this image with an image-reading tool before using it.
        """)
        let name = "we \"quote\" \\ \n\t\u{1B}\u{08}\u{0C}\u{7F}\u{2028} é👩‍💻.txt"
        let odd = AttachmentPolicy.reference(name: name, mimeType: "text/plain", path: "/x/a \"b\"\nc.txt")
        #expect(odd == #"Attached file: "we \"quote\" \\ \n\t\u001b\b\f"# + "\u{7F}\u{2028} é👩‍💻.txt\" (text/plain)\n"
            + #"Path: "/x/a \"b\"\nc.txt""# + "\n"
            + "Read this file with the appropriate tools; inspect the portions needed for the request.")
        #expect(AttachmentPolicy.referencedPath(photo) == "/home/user/zeros/app/photo.jpg")
        #expect(AttachmentPolicy.referencedPath(odd) == "/x/a \"b\"\nc.txt")
        #expect(AttachmentPolicy.referencedPath("Path: \"/x\"") == nil)
    }
}
