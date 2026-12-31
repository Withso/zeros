package build.zeros.session.above

import build.zeros.core.AgentId
import build.zeros.core.above.DeskState
import build.zeros.core.changes.Wakefulness
import build.zeros.core.send.MessageContent
import build.zeros.core.send.QueueRow
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendProblem
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason
import build.zeros.core.trouble.Trouble
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Only one place above the message field says that the workspace didn't start, and has the button. */
class WakeRowTest {
    private val failed = Trouble.DidNotStart(true, null, listOf(Trouble.Action.Recover))
    private val buttons = listOf(Wakefulness.Asleep, Wakefulness.Starting, Wakefulness.Failed, Wakefulness.Closed)

    private fun waiting(reason: WaitReason): SendState {
        val message = QueuedMessage("1", MessageContent("Hello"), SendOptions(AgentId.Claude), createdAt = 0)
        return SendState(isReady = true, rows = listOf(QueueRow(message, reason, isOnServer = false)))
    }

    /** The cards that say it or have a button for it, and the row as null. */
    private fun DeskState.places(button: Wakefulness?): List<AboveCard?> {
        val hasRow = hasWakeRow(button)
        val card = layoutAbove(wake = button.takeIf { hasRow }).card
        return listOf(card.takeUnless { it == AboveCard.Wake })
    }

    @Test
    fun withoutAMessageItStandsInTheRow() {
        for (button in listOf(Wakefulness.Failed, Wakefulness.Closed)) {
            assertEquals(listOf<AboveCard?>(null), DeskState(trouble = failed).places(button))
        }
        assertEquals(listOf<AboveCard?>(null), DeskState().places(Wakefulness.Asleep))
    }

    @Test
    fun aMessageThatWaitsSaysItItself() {
        val problem = WaitReason.Problem(SendProblem.WorkspaceDidNotStart, null)
        for (reason in listOf(problem, WaitReason.Workspace)) {
            for (button in buttons) {
                val desk = DeskState(send = waiting(reason), trouble = failed)
                assertFalse(desk.hasWakeRow(button), "$reason $button")
            }
        }
        val desk = DeskState(send = waiting(problem), trouble = failed)
        assertEquals(listOf<AboveCard?>(AboveCard.Queue), desk.places(Wakefulness.Failed))
        // This one waits for something else, so it says nothing of the workspace.
        assertTrue(DeskState(send = waiting(WaitReason.Paused)).hasWakeRow(Wakefulness.Asleep))
    }

    @Test
    fun aMessageThatEndedWithTheStartKeepsItsCard() {
        val desk = DeskState(trouble = failed.copy(unsentId = "1"))
        for (button in buttons) assertEquals(listOf<AboveCard?>(AboveCard.Trouble), desk.places(button), "$button")
    }

    @Test
    fun theCardStaysWhereTheRowDoesNotSayIt() {
        for (button in listOf(null, Wakefulness.Asleep)) {
            assertEquals(listOf<AboveCard?>(AboveCard.Trouble), DeskState(trouble = failed).places(button))
        }
    }

    @Test
    fun onlyTwoPillsFitAndWritingKeepsJustTheQueue() {
        val desk = DeskState(send = waiting(WaitReason.Agent))

        fun row(typing: Boolean) =
            desk
                .layoutAbove(
                    background = true,
                    setup = true,
                    limit = true,
                    wake = Wakefulness.Asleep,
                    review = true,
                    typing = typing,
                ).pills
        assertEquals(listOf(SessionPill.Background, SessionPill.Queue), row(false))
        assertEquals(listOf(SessionPill.Queue), row(true))
        assertEquals(AboveLayout(AboveCard.Queue), desk.layoutAbove(queueOpen = true, background = true))
        assertEquals(AboveLayout(AboveCard.Background), desk.layoutAbove(expanded = true, background = true))
        assertEquals(
            listOf(SessionPill.Setup, SessionPill.Limit),
            DeskState().layoutAbove(setup = true, limit = true, wake = Wakefulness.Asleep, review = true).pills,
        )
        assertEquals(
            listOf(SessionPill.Wake, SessionPill.Review),
            DeskState().layoutAbove(wake = Wakefulness.Asleep, review = true).pills,
        )
    }

    @Test
    fun anActivePickerOrFieldProblemCannotStackWithAnErrorOrAQueue() {
        val desk = DeskState(send = waiting(WaitReason.Paused), trouble = failed)
        assertEquals(AboveLayout(AboveCard.Composer), desk.layoutAbove(list = true, problem = true, setup = true))
        assertEquals(AboveLayout(AboveCard.Viewer), desk.layoutAbove(viewer = true, problem = true, failedSetup = true))
        assertEquals(AboveLayout(AboveCard.Composer), desk.layoutAbove(problem = true, background = true))
        assertEquals(AboveLayout(AboveCard.Trouble), desk.layoutAbove(failedSetup = true, review = true))
        assertEquals(AboveLayout(AboveCard.Setup), desk.copy(trouble = null).layoutAbove(failedSetup = true))
        assertEquals(AboveLayout(AboveCard.Queue), desk.copy(trouble = null).layoutAbove(background = true))
    }

    @Test
    fun nothingWakesItWhileTheCloudIsOff() {
        for (button in buttons) assertFalse(DeskState(isCloudOff = true).hasWakeRow(button))
    }
}
