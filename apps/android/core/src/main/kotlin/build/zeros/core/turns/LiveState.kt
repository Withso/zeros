package build.zeros.core.turns

import build.zeros.core.asks.PlanResult
import build.zeros.core.asks.ViewerAsk
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.send.SentNames
import build.zeros.core.trouble.Stopped

/** What a chat shows depends on this too, besides its saved messages. */
public data class LiveState(
    /** The agent works. Null if nobody knows; then the last turn says it. */
    val isWorking: Boolean? = null,
    /** A question, a permission or a plan is open. The agent waits for the person then. */
    val isAskingPerson: Boolean = false,
    /** The agent's process has ended or the workspace sleeps, so nothing that it began goes on. */
    val isGone: Boolean = false,
    /** The setting "In-between messages". Without it they are steps of the groups. */
    val showsInBetween: Boolean = true,
    /** Who wrote a message, by its id. A present key with no author is the viewer. */
    val authors: Map<String, Author?> = emptyMap(),
    val unknownWriter: Author? = null,
    val sentIds: Set<String> = emptySet(),
    val sentNames: Map<String, SentNames> = emptyMap(),
    /** Null if nobody knows; then the saved messages say it. Empty for a workspace that sleeps. */
    val background: LiveBackground? = null,
    /** The pull requests of the workspace that were merged. No message says it. */
    val merges: List<Merge> = emptyList(),
    /** Who stopped a turn, by the message that began it. Null if nobody knows; then the messages say only that. */
    val stopped: Map<String, Stopped>? = null,
    /** The person tapped Stop, and the agent hasn't stopped yet. */
    val isStopping: Boolean = false,
    /** The agent tries to reach its model again since then, in the time of the server. */
    val reconnectingSince: Long? = null,
    /** The messages that a card above the message field shows instead. */
    val inCards: Set<String> = emptySet(),
    val viewerPlan: ViewerAsk.Review? = null,
    val pendingPlan: WaitingAsk? = null,
    val planResults: Map<String, PlanResult> = emptyMap(),
    /** The turn that ended the chat and offers to continue in a new one. */
    val recoveryTurn: String? = null,
)

public data class Merge(
    val number: Int,
    /** When, in the time of the server. */
    val at: Long,
)

/** What goes on beside the agent at this moment. */
public data class LiveBackground(
    val tasks: List<LiveTask>,
    /** The agent has nothing to do until one of them ends. */
    val isAwaited: Boolean = false,
)

public data class LiveTask(
    val id: String,
    val name: String,
    /** `local_bash`, `local_agent` and so on. */
    val type: String?,
    val command: String?,
    val startedAt: Long,
)
