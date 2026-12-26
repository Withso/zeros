import SwiftUI
import UIKit
import ZerosCore

/// Copying a chat's text or link, and sharing it.
extension SessionModel {
    /// The chat's page on the web, for people who may see this workspace. A closed chat has none, and neither has a
    /// workspace that only one person may see.
    var chatLink: URL? {
        guard isListed, !isClosed, let row, row.privateOwnerUserId == nil,
              let channel = AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "") else { return nil }
        return ChatLink.url(app: channel.webApp, organization: scope.organization()?.slug, workspace: row.number, chat: key.chatID)
    }

    func copyLink() {
        guard let chatLink else { return }
        UIPasteboard.general.setItems([["public.url": chatLink, "public.utf8-plain-text": chatLink.absoluteString]],
                                      options: [.localOnly: true])
        say(SessionNotice(id: "copied", words: String(localized: "Copied")))
    }

    func copyTranscript(_ mode: ChatTranscript.Mode) {
        Task {
            guard let copy = await transcript(mode, notice: String(localized: "Copying…")) else { return }
            UIPasteboard.general.setItems([["public.utf8-plain-text": copy.text]], options: [.localOnly: true])
            say(SessionNotice(id: "copied", words: copy.isCut ? String(localized: "Copied the newest part") : String(localized: "Copied")))
        }
    }

    /// Apple's share sheet with the chat's text as a file, where the chat has no link.
    func shareTranscript() {
        Task {
            guard let copy = await transcript(.concise, notice: String(localized: "Preparing…")) else { return }
            dismissSaid()
            do {
                let file = try SessionTranscriptFile.write(copy.text, title: listedChat.name)
                present("share") { SessionShareSheet(file: file) }
            } catch {
                work.problem = String(localized: "The chat couldn’t be shared. Try again.")
            }
        }
    }

    /// The whole chat as text, or nil after saying why there is none. `notice` shows while that takes long.
    private func transcript(_ mode: ChatTranscript.Mode, notice: String) async -> ChatTranscript? {
        let slow = Task {
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            say(SessionNotice(id: "copying", words: notice), for: .seconds(120))
        }
        defer {
            slow.cancel()
            if said?.id == "copying" { dismissSaid() }
        }
        let key = key, workspaces = workspaces
        do {
            let whole = try await WholeChat.read(key.chatID, held: page?.read.snapshot) { try await workspaces.history(key, $0) }
            let copy = await Self.written(whole, mode: mode, title: workspaces.session(key)?.chat.title, folder: folder)
            guard copy.count > 0 else {
                say(SessionNotice(id: "copied", words: String(localized: "No messages yet")))
                return nil
            }
            return copy
        } catch is CancellationError {
            return nil
        } catch {
            work.problem = Self.problem(error, String(localized: "The chat couldn’t be read. Try again."))
            return nil
        }
    }

    /// Where the chat's agent works on the workspace's computer.
    private var folder: String? {
        guard case .string(let path)? = workspaces.session(key)?.fields["folder"], path.hasPrefix("/") else { return nil }
        return path
    }

    /// A long chat takes a moment, and the screen goes on meanwhile.
    @concurrent private nonisolated static func written(_ chat: WholeChat, mode: ChatTranscript.Mode, title: String?, folder: String?) async
        -> ChatTranscript {
        ChatTranscript(chat, mode: mode, title: title, folder: folder, at: Date())
    }
}

/// The chat's text as a file with the chat's name.
nonisolated enum SessionTranscriptFile {
    static func write(_ text: String, title: String, in folder: URL = .temporaryDirectory) throws -> URL {
        let folder = folder.appending(component: "shared-chat")
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(component: name(title))
        try Data(text.utf8).write(to: file, options: [.atomic, .completeFileProtection])
        return file
    }

    /// A name every place takes: without what splits paths, and not too long.
    static func name(_ title: String) -> String {
        let plain = title.map { "/\\:*?\"<>|".contains($0) || $0.isNewline ? "-" : String($0) }.joined()
            .trimmingCharacters(in: CharacterSet(charactersIn: ". ").union(.controlCharacters))
        return (plain.isEmpty ? "Chat" : String(plain.prefix(60))) + ".md"
    }
}

/// Apple's own share sheet.
private struct SessionShareSheet: View {
    let file: URL

    var body: some View {
        SessionActivity(items: [file])
            .ignoresSafeArea()
            .presentationDetents([.medium, .large])
    }
}

private struct SessionActivity: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
