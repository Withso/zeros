import SwiftUI
import ZerosCore

/// What stands above the message field, as far as VoiceOver tells of it. Two that are equal give nothing to say.
nonisolated struct SessionCardsHeard: Equatable {
    enum Queue: Equatable {
        /// It goes by itself.
        case queued(Int)
        case stopped(Int)
        case unsure, notSent
    }

    /// The front ask, and what went wrong with your answer to it.
    var ask: String?
    var problem: String?
    var error: String?
    var queue: Queue?
    /// The phone's queue was read. What it held before you opened the chat is no news.
    var isRead = false
}

extension SessionDesk {
    var heard: SessionCardsHeard {
        var heard = SessionCardsHeard()
        heard.ask = announcedAsk.map(id) ?? (canAct ? nil : hooks.page()?.pendingID)
        heard.problem = SessionAnswerProblem.words(state)
        heard.error = asksAboutStop ? "stop" : trouble?.id
        heard.isRead = sender.loaded
        heard.queue = queue.flatMap { face in
            switch face.wait {
            case .refused: .notSent
            case .unconfirmed: .unsure
            case .pausedByStop: .stopped(face.count)
            // The card about the error says it.
            case .pausedByError: nil
            case .agent, .files, .workspace, .connection, .maintenance, .until: .queued(face.count)
            }
        }
        return heard
    }

    private func id(_ front: Front) -> String {
        switch front {
        case .question(let question), .page(let question, _, _): question.id
        case .approval(let approval): approval.id
        case .plan(let plan):
            switch plan.source {
            case .live(let approval): approval.id
            case .parked(let id), .written(let id): id
            }
        }
    }

    /// What VoiceOver says once when the cards change: the one that needs you most. Nil when nothing new stands there.
    func spoken(from old: SessionCardsHeard, to new: SessionCardsHeard, at now: Date = Date()) -> String? {
        if let ask = new.ask, ask != old.ask { return asked }
        if let problem = new.problem, problem != old.problem { return problem }
        if let error = new.error, error != old.error {
            if asksAboutStop { return SessionStopCard.title }
            return trouble.map { [$0.title, $0.detail(now: now)].compactMap(\.self).joined(separator: ". ") }
        }
        guard old.isRead else { return nil }
        switch new.queue {
        case .queued(let count):
            if case .queued(let before) = old.queue, before >= count { return nil }
            return String(localized: "Queued.")
        case .notSent: return old.queue == .notSent ? nil : String(localized: "Not sent.")
        case .unsure: return old.queue == .unsure ? nil : String(localized: "Not sure if it arrived")
        case .stopped(let count):
            if case .stopped = old.queue { return nil }
            return count == 1 ? String(localized: "Stopped. 1 message paused.") : String(localized: "Stopped. \(count) messages paused.")
        case nil: return nil
        }
    }

    /// The title of the card in front.
    private var asked: String? {
        switch announcedAsk {
        case .question(let question):
            SessionQuestionWords.title(of: question, on: SessionQuestionWords.page(draft(for: question), of: question))
        case .page(let question, _, _): SessionOpenPageCard.title(question.form?.server)
        case .approval(let approval): SessionApprovalFace(approval, workspace: folder, row: row(of: approval)).title
        case .plan: String(localized: "Plan ready for review")
        case nil:
            switch readOnlyAsk {
            case .question(let items): items.first.map(SessionQuestionWords.title)
            case .approval(let row): row.title
            case .plan: String(localized: "Plan ready for review")
            case .liveApproval, nil: nil
            }
        }
    }
}

/// Tells VoiceOver of the cards, without moving its focus, and only while you are on the screen.
struct SessionCardsSpoken: ViewModifier {
    let desk: SessionDesk
    @State private var isOnScreen = false
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .onAppear { isOnScreen = true }
            .onDisappear { isOnScreen = false }
            .onChange(of: desk.heard) { old, new in
                guard isOnScreen, phase == .active, let words = desk.spoken(from: old, to: new) else { return }
                AccessibilityNotification.Announcement(words).post()
            }
    }
}
