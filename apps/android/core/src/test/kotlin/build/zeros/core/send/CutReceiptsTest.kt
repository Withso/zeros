package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.CutHistory
import build.zeros.core.link.CutRow
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CutReceiptsTest {
    private val history = CutHistory(7, "end", 4, 3)

    private fun receipt(
        id: String,
        sequence: Long,
    ) = PromptReceipt("workspace", "chat", id, sequence, 0, ServerValue.Known(WorkspaceState.Running))

    private val end = CutRow("end", false)
    private val steer = CutRow("mine", true)

    @Test
    fun aLongAnswerCanPushTheAnchorOutsideTheWindow() {
        val agent = List(40) { CutRow("agent-$it", false) }
        val mine = setOf("mine")
        assertEquals(history, history.atSend(emptyList(), agent, mine, mine))
        val mixed = agent.take(12) + steer + agent.drop(13)
        assertEquals(
            history.copy(lastMsgId = "mine", sequence = 4),
            history.atSend(listOf(receipt("mine", 4)), mixed, mine, mine),
        )
    }

    @Test
    fun anOfflineEditUsesOnlyTheReceiptsOfTheTranscriptItSaved() {
        val offline = history.copy(sequence = null, visible = setOf("first", "third"))
        val restored = WireJson.decodeFromString<CutHistory>(WireJson.encodeToString(offline))
        val earlier = listOf(receipt("first", 1), receipt("second", 2), receipt("third", 3))
        assertEquals(history, restored.atSend(earlier, listOf(end), emptySet(), emptySet()))
        assertFailsWith<CloudFailure> {
            restored.atSend(earlier + receipt("other", 4), listOf(end), emptySet(), emptySet())
        }
    }

    @Test
    fun aVisibleSteerCannotHideAnEarlierReceiptFromAnotherDevice() {
        val tail = listOf(end, steer)
        val mine = setOf("mine")
        val receipts = listOf(receipt("other", 4), receipt("mine", 5))
        assertFailsWith<CloudFailure> { history.atSend(receipts, tail, mine, mine) }
        assertFailsWith<CloudFailure> { history.atSend(receipts.takeLast(1), tail, mine, emptySet()) }
        assertEquals(
            history.copy(lastMsgId = "mine", sequence = 4),
            history.atSend(listOf(receipt("mine", 4)), tail, mine, mine),
        )
    }
}
