import Foundation
import Observation
import SwiftUI

/// The steps you opened in a sheet and what their boxes show. It outlives the rows, which the list takes away while they
/// are off the screen.
@MainActor @Observable
final class SessionStepsState {
    /// The boxes of each open step. A step without any is closed.
    private(set) var boxes: [String: [SessionBoxFace]] = [:]
    /// The step you opened last, until the sheet has brought it into view.
    @ObservationIgnored var revealing: String?
    @ObservationIgnored private var unfolded: [String: Set<Int>] = [:]
    /// What the boxes were made of, and which making of a step is the newest on the screen.
    @ObservationIgnored private var made: [String: SessionStep] = [:]
    @ObservationIgnored private var shown: [String: Int] = [:]
    @ObservationIgnored private var asked = 0

    func isOpen(_ id: String) -> Bool { boxes[id] != nil }

    /// The step unfolds once its boxes are made, so that they come in with it. That takes a few milliseconds.
    func open(_ step: SessionStep, with animation: Animation?) async { await make(step, with: animation) }

    func close(_ id: String, with animation: Animation?) {
        unfolded[id] = nil
        made[id] = nil
        withAnimation(animation) { boxes[id] = nil }
    }

    /// New output, or the step's end.
    func update(_ step: SessionStep) async {
        guard isOpen(step.id), made[step.id] != step else { return }
        await make(step, with: nil, opens: false)
    }

    func unfold(_ box: Int, of step: SessionStep, with animation: Animation?) async {
        unfolded[step.id, default: []].formSymmetricDifference([box])
        await make(step, with: animation, opens: false)
    }

    private func make(_ step: SessionStep, with animation: Animation?, opens: Bool = true) async {
        asked += 1
        let turn = asked
        let new = await SessionBoxFace.make(step, unfolded: unfolded[step.id] ?? [])
        // A longer making may end after a newer one, and the step may be closed again by then.
        guard turn > shown[step.id] ?? 0, opens || isOpen(step.id) else { return }
        shown[step.id] = turn
        made[step.id] = step
        withAnimation(animation) { boxes[step.id] = new }
    }
}
