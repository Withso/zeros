import Foundation
import Observation
import ZerosCore

/// One open bridge socket: text frames out, frames in, until it closes.
nonisolated protocol BridgeSocket: AnyObject, Sendable {
    func send(_ text: String) async throws
    /// The next frame; throws once the socket has closed.
    func receive() async throws -> Data
    func close()
}

/// The workspace refused the phone on this socket (`CONNECTION_REJECTED`): opening it again won't help.
nonisolated struct BridgeRefused: Error, Equatable {}

/// The connect answer named a socket the phone won't open (not `wss`): asking again gets the same one.
nonisolated struct BridgeTicketInvalid: Error, Equatable {}

/// A chat's live questions and approvals, over the same bridge the Mac uses. It opens only while the screen asks for it
/// (a turn runs, or the chat shows a question), reconnects with a backoff while it is wanted, and drops everything
/// when it closes, since what the workspace still waits on is sent again on the next connect.
@MainActor @Observable
final class LiveAskConnection {
    private(set) var session: LiveAskSession?
    @ObservationIgnored private var socket: (any BridgeSocket)?
    /// The run that owns the socket and session; a cancelled run never touches its replacement's.
    @ObservationIgnored private var owner = 0
    /// Answers whose write hasn't finished yet, by frame id.
    @ObservationIgnored private var writing: Set<String> = []
    /// What you picked and wrote on each card, by ask id. A reconnect drops the cards and the workspace sends them again,
    /// so these outlive the socket. A card still shows it while it fades away, so it goes when the next ask comes. Kept in
    /// memory only.
    private var kept: [String: LiveAskDraft] = [:]
    /// Asks that are over, whose drafts are still in `kept`.
    @ObservationIgnored private var over: Set<String> = []
    /// The last answer to each ask, for "Try again": the same one goes out, never another.
    @ObservationIgnored private var last: [String: BridgeClientFrame] = [:]
    @ObservationIgnored var allowances = ChatAllowances()
    @ObservationIgnored private var chat: ChatCacheKey?
    /// Asks an earlier "Allow for this chat" answers: no card for them unless that answer doesn't arrive.
    private var quiet: Set<String> = []
    private struct Reply {
        let id: String
        let words: [String: String]
        let followUp: String?
    }
    /// A changed retry can lose to an earlier answer. Keep only non-secret words until settlement.
    @ObservationIgnored private var replies: [String: [Reply]] = [:]
    @ObservationIgnored private var recentIDs: [String] = []
    /// Answers out when the socket closed.
    @ObservationIgnored private var interrupted: Set<String> = []
    /// A replay can settle with the ID sent on a previous socket.
    @ObservationIgnored private var previousReplies: [String: Set<String>] = [:]
    /// Asks on screen when the socket closed. One that the workspace doesn't repeat on the next socket has ended.
    @ObservationIgnored private var missing: [String: LiveAsk] = [:]
    /// Requests about the session itself, by frame id: how each ended.
    @ObservationIgnored private var requests: [String: CheckedContinuation<Bool, Never>] = [:]
    /// An ask left the screen by itself or by an answer. What you wrote on its card is still kept while this runs.
    @ObservationIgnored var ended: @MainActor (LiveAskSession.Ending) -> Void = { _ in }
    /// A shared workspace can let you write while someone else owns the turn.
    @ObservationIgnored var mayAnswer: @MainActor (LiveAsk) -> Bool = { _ in true }
    /// An answer the agent didn't wait on also goes out as the next message.
    @ObservationIgnored var says: @MainActor (String) -> Void = { _ in }
    @ObservationIgnored private let transport: any ShellTransport
    @ObservationIgnored private let now: () -> Date
    /// The phone's own clock, for "Waiting for you · 1m", which the screen counts on against the time it shows. `now`
    /// stamps what is sent, and a test or the fixture can hold it still.
    @ObservationIgnored private let clock: () -> Date
    @ObservationIgnored private let uuid: () -> UUID

    init(transport: any ShellTransport, now: @escaping () -> Date, clock: @escaping () -> Date = Date.init,
         uuid: @escaping () -> UUID) {
        self.transport = transport
        self.now = now
        self.clock = clock
        self.uuid = uuid
    }

    /// What the agent waits on in this chat, oldest first.
    var asks: [LiveAsk] { session?.asks ?? [] }

    func state(of ask: LiveAsk) -> LiveAskSession.AnswerState? {
        if let state = session?.answers[ask.id] { return state }
        if case .approval(let approval) = ask, let chat, asks.contains(ask),
           allowances.manual(approval, in: chat) != nil { return .unconfirmed }
        return nil
    }

    /// The cards to show: not one an earlier choice is answering now, nor one that ended before your answer.
    var waiting: [LiveAsk] {
        asks.filter { ask in
            switch state(of: ask) {
            case .expired: false
            case .sending, nil: !quiet.contains(ask.id) || !mayAnswer(ask)
            case .unconfirmed, .refused: true
            }
        }
    }

    func kept(for question: LiveQuestion) -> LiveAskDraft { kept[LiveAsk.question(question).id] ?? LiveAskDraft(question) }

    func keep(_ draft: LiveAskDraft, for question: LiveQuestion) { kept[LiveAsk.question(question).id] = draft }

    /// Answers this approval and every later call of the same tool in this chat, without a card.
    func allowForChat(_ approval: LiveApproval) {
        guard let (chat, rule, option) = choice(for: approval) else { return }
        quiet.remove(LiveAsk.approval(approval).id)
        post(.approve(approval, optionId: option.id), allowing: chat, remember: rule)
    }

    private func choice(for approval: LiveApproval) -> (ChatCacheKey, ChatAllowances.Rule, LiveApproval.Option)? {
        let ask = LiveAsk.approval(approval)
        guard mayAnswer(ask), let chat, chat.chatID == approval.chatId, let session, session.ready, socket != nil,
              session.executionId == nil || session.executionId == approval.executionId,
              session.asks.contains(ask), state(of: ask) != .expired, state(of: ask) != .sending,
              allowances.mayUse(chat), let rule = ChatAllowances.Rule(approval, agent: session.agentId),
              let option = rule.allowance.option(for: approval) else { return nil }
        return (chat, rule, option)
    }

    /// Sends the last answer to this ask once more: the workspace takes a repeat of the same answer as the first.
    func answerAgain(_ ask: LiveAsk) {
        if let frame = last[ask.id] { answer(frame) }
    }

    func canAnswerAgain(_ ask: LiveAsk) -> Bool { last[ask.id] != nil }

    /// The open session can take a request about itself.
    var canCompact: Bool { session?.executionId != nil }

    /// Asks the agent to shorten what it keeps of this chat. False when the workspace refused it or can't be reached.
    /// The workspace answers only a refusal, so no word within a few seconds is a yes.
    func compact() async -> Bool {
        guard let socket, let session, let execution = session.executionId else { return false }
        let id = nextID()
        let text = BridgeClientFrame.compact(agentId: session.agentId, executionId: execution).encoded(id: id, at: now())
        return await withCheckedContinuation { answer in
            requests[id] = answer
            Task {
                do {
                    try await socket.send(text)
                    try? await Task.sleep(for: Self.refusalTime)
                    requests.removeValue(forKey: id)?.resume(returning: true)
                } catch {
                    requests.removeValue(forKey: id)?.resume(returning: false)
                }
            }
        }
    }

    nonisolated static let refusalTime: Duration = .seconds(5)

    /// Keeps the socket open until the task is cancelled. A workspace that refuses the phone ends the run; one that is
    /// stopped is asked again later without waking it, in case it is started elsewhere; anything else retries after
    /// 1 s, doubling to a minute.
    func run(_ key: ChatCacheKey, agentId: String) async {
        owner += 1
        let run = owner
        var delay = Duration.seconds(1)
        var opened: (any BridgeSocket)?
        while !Task.isCancelled, owner == run {
            do {
                let socket = try await transport.openBridge(key.workspace)
                opened = socket
                guard !Task.isCancelled, owner == run else { break }
                self.socket = socket
                chat = key
                session = LiveAskSession(chatId: key.chatID, agentId: agentId, interrupted: interrupted, replyIDs: previousReplies)
                // A socket's receive doesn't end on cancel by itself: closing it does.
                try await withTaskCancellationHandler {
                    try await pump(socket, run: run) { delay = .seconds(1) }
                } onCancel: {
                    socket.close()
                }
            } catch is CancellationError {
                break
            } catch is BridgeRefused {
                break
            } catch is BridgeTicketInvalid {
                break
            } catch let refusal as CloudRefusal where refusal.code != Self.notRunning {
                break
            } catch CloudReadFailure.unavailable {
                break
            } catch ShellError.missingFixture {
                break
            } catch {
                // Closed, unreachable or stopped for now: try again below.
            }
            release(opened, run: run)
            opened = nil
            guard !Task.isCancelled, owner == run else { break }
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, .seconds(60))
        }
        release(opened, run: run)
        if owner == run { session = nil }
    }

    /// The control plane's answer for a workspace that isn't running; it may be started from the Mac at any time.
    nonisolated static let notRunning = "cloud_workspace_not_running"

    private func pump(_ socket: any BridgeSocket, run: Int, connected: () -> Void) async throws {
        while true {
            let data = try await socket.receive()
            try Task.checkCancellation()
            guard owner == run else { throw CancellationError() }
            guard let frame = try? BridgeServerFrame.parse(data) else { continue }
            if frame == .rejected { throw BridgeRefused() }
            if case .ready = frame {
                // Said again on an open socket, the workspace's own line to its machine is a new one, maybe to a program
                // that started again: what still waits is sent again after the chat is loaded, and the rest is over.
                if session?.ready == true { setAside() }
                connected()
            }
            if case let .settled(chat, askID, _, result) = frame, chat == nil || chat == session?.chatId {
                if let result, let ask = missing.removeValue(forKey: askID) {
                    finish(.init(ask: ask, how: historyEnding(result), replyID: result.replyId))
                }
                if let key = self.chat, case .approval(let approval) = asks.first(where: { $0.id == askID }) {
                    allowances.keep(nil, for: approval, in: key)
                }
                last[askID] = nil
                quiet.remove(askID)
            }
            if case let .failed(id?, _, _) = frame { requests.removeValue(forKey: id)?.resume(returning: false) }
            let previousActor = session?.actingUserId
            let replies = session?.receive(frame) ?? []
            tellEndings()
            for reply in replies { try await socket.send(reply.encoded(id: nextID(), at: now())) }
            if case .loaded = frame { settleMissing(run: run) }
            if case .ask(let ask) = frame, asks.contains(ask) {
                missing[ask.id] = nil
                forgetDrafts(before: ask)
            }
            if case .ask(.approval(let approval)) = frame, let chat, asks.contains(.approval(approval)) {
                let id = LiveAsk.approval(approval).id
                if let option = allowances.manual(approval, in: chat) {
                    quiet.remove(id)
                    last[id] = approval.options.contains { $0.id == option } ? .approve(approval, optionId: option) : nil
                } else {
                    if case .approve(let prior, _) = last[id], prior.executionId != approval.executionId {
                        last[id] = nil
                        quiet.remove(id)
                    }
                    allowQuietly(approval)
                }
            }
            // The worker can replay the asks before naming the acting user.
            if previousActor != session?.actingUserId, session?.actingUserId != nil {
                for case .approval(let approval) in asks where state(of: .approval(approval)) == nil { allowQuietly(approval) }
            }
        }
    }

    func historyEnding(_ result: InteractionResult) -> LiveAskSession.Ending.How {
        result.ending(replies: Set(recentIDs))
    }

    private func tellEndings() {
        for ending in session?.takeEndings() ?? [] { finish(ending) }
    }

    private func finish(_ ending: LiveAskSession.Ending) {
        let id = ending.ask.id
        if case .approval(let approval) = ending.ask, let chat {
            allowances.keep(nil, for: approval, in: chat)
        }
        if ending.how == .answeredHere, let winner = ending.replyID,
           let text = replies[id]?.first(where: { $0.id == winner })?.followUp {
            says(text)
        }
        ended(ending)
        replies[id] = nil
        last[id] = nil
        over.insert(id)
    }

    /// Return each distinct losing edit once, without repeating unchanged parts of a multi-part answer.
    func unsentWords(_ question: LiveQuestion, ending: LiveAskSession.Ending) -> [String] {
        let attempts = replies[ending.ask.id] ?? []
        let winner = attempts.first { ending.how == .answeredHere && $0.id == ending.replyID }?.words ?? [:]
        let draft = kept(for: question), initial = LiveAskDraft(question)
        var seen: [String: Set<String>] = [:], words: [String] = []
        for attempt in attempts.map(\.words) + [draft.words] {
            for item in question.items where !item.secret {
                guard let text = attempt[item.id], !text.isEmpty, text != winner[item.id],
                      text != initial.words[item.id], seen[item.id, default: []].insert(text).inserted else { continue }
                words.append(text)
            }
        }
        return words
    }

    /// A missing card proves neither acceptance nor who answered it.
    private func settleMissing(run: Int) {
        interrupted = []
        guard !missing.isEmpty else { return }
        Task {
            try? await Task.sleep(for: .seconds(2))
            guard owner == run, session?.ready == true else { return }
            for (id, ask) in missing where !asks.contains(where: { $0.id == id }) {
                finish(.init(ask: ask, how: .ended))
            }
            missing = [:]
        }
    }

    private func forgetDrafts(before ask: LiveAsk) {
        // One that was thought to be over, and is asked again.
        over.remove(ask.id)
        for askID in over { kept[askID] = nil }
        over = []
    }

    private func allowQuietly(_ approval: LiveApproval) {
        let ask = LiveAsk.approval(approval)
        // One you answered yourself keeps your answer, also when it didn't arrive: a No is never turned into a yes.
        guard last[ask.id] == nil || quiet.contains(ask.id), let (chat, rule, option) = choice(for: approval),
              allowances.manual(approval, in: chat) == nil,
              allowances.contains(rule, in: chat) else { return }
        quiet.insert(ask.id)
        post(.approve(approval, optionId: option.id), allowing: chat)
    }

    /// Sends one answer. Nothing leaves while an earlier answer to the same ask is on its way. The deadline starts
    /// when the answer is sent off, not when the write ends.
    func answer(_ frame: BridgeClientFrame) {
        // Your own answer: the card shows it on its way, whatever an earlier choice said.
        if let askID = frame.askID { quiet.remove(askID) }
        post(frame)
    }

    private func post(_ frame: BridgeClientFrame, allowing: ChatCacheKey? = nil, remember: ChatAllowances.Rule? = nil) {
        let requestId = nextID()
        guard let socket, let ask = frame.ask, mayAnswer(ask), asks.contains(ask),
              let outgoing = session?.send(frame, requestId: requestId) else { return }
        if let askID = frame.askID {
            last[askID] = frame
            if case .approve(let approval, let option) = frame, let chat, !quiet.contains(askID) {
                allowances.keep(option, for: approval, in: chat)
            }
            recentIDs.append(requestId)
            if recentIDs.count > 256 { recentIDs.removeFirst() }
            if case let .answer(question, answers) = frame {
                var words: [String: String] = [:]
                for item in question.items where !item.secret {
                    words[item.id] = answers.first { $0.questionId == item.id }?.freeText
                }
                replies[askID, default: []].append(Reply(id: requestId, words: words,
                                                         followUp: question.blocking ? nil : question.followUp(answers)))
            }
        }
        let text = outgoing.encoded(id: requestId, at: now())
        writing.insert(requestId)
        Task {
            do {
                guard self.socket === socket, mayAnswer(ask), asks.contains(ask) else { throw CancellationError() }
                if let allowing {
                    guard chat == allowing, allowances.mayUse(allowing) else { throw CancellationError() }
                    if let remember { allowances.remember(remember, in: allowing) }
                }
                try await socket.send(text)
                writing.remove(requestId)
            } catch {
                // It never left: the card can be answered again.
                writing.remove(requestId)
                session?.timedOut(requestId)
            }
        }
        Task {
            try? await Task.sleep(for: CloudBridge.answerTimeout)
            // A write still under way can't be allowed to land after a second answer: drop its socket, which
            // reconnects, and the workspace sends again what it still waits on.
            if writing.remove(requestId) != nil { socket.close() }
            // No word in time: the card can be answered again.
            session?.timedOut(requestId)
            tellEndings()
        }
    }

    /// Access to the chat is gone: the run stops, its socket closes, and what was written on its cards is forgotten.
    func invalidate() {
        owner += 1
        socket?.close()
        socket = nil
        session = nil
        writing = []
        kept = [:]
        over = []
        last = [:]
        if let chat { allowances.forget(chat) }
        chat = nil
        quiet = []
        replies = [:]
        recentIDs = []
        interrupted = []
        previousReplies = [:]
        missing = [:]
        for request in requests.values { request.resume(returning: false) }
        requests = [:]
    }

    /// Closes a socket; clears the shared state only when it is the current run's own.
    private func release(_ closing: (any BridgeSocket)?, run: Int) {
        closing?.close()
        guard owner == run, let closing, closing === socket else { return }
        socket = nil
        setAside()
    }

    /// Nothing that was open counts any more: the workspace sends again what it still waits on.
    private func setAside() {
        interrupted.formUnion(session?.outstanding ?? [])
        for ask in (session?.asks ?? []) + (session?.awaitingReceipt ?? []) { missing[ask.id] = ask }
        previousReplies = session?.replyIDs.filter { missing[$0.key] != nil } ?? [:]
        session?.reset()
        for request in requests.values { request.resume(returning: false) }
        requests = [:]
    }

    private func nextID() -> String { uuid().uuidString.lowercased() }
}

/// A `URLSessionWebSocketTask` as a bridge socket.
nonisolated final class WebSocketBridge: BridgeSocket, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    /// The relay negotiates worker features on the upgrade itself.
    static func request(url: URL, protocols: [String]) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
        request.setValue(CloudBridge.connectFeatures, forHTTPHeaderField: "X-Zeros-Client-Features")
        return request
    }

    init(url: URL, protocols: [String], session: URLSession = .shared) {
        var request = Self.request(url: url, protocols: protocols)
        #if DEBUG
        request = TestServer.current?.reroute(request) ?? request
        #endif
        task = session.webSocketTask(with: request)
        // The largest frame the workspace sends.
        task.maximumMessageSize = 16 << 20
        task.resume()
    }

    func send(_ text: String) async throws { try await task.send(.string(text)) }

    func receive() async throws -> Data {
        switch try await task.receive() {
        case .string(let text): Data(text.utf8)
        case .data(let data): data
        @unknown default: Data()
        }
    }

    func close() { task.cancel(with: .normalClosure, reason: nil) }
}
