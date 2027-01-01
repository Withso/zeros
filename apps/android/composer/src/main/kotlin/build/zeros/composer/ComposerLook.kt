package build.zeros.composer

import android.net.Uri
import build.zeros.composer.over.ContextLook
import build.zeros.composer.voice.DictationProblem
import build.zeros.composer.voice.DictationState
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.OfferedAgents
import build.zeros.core.composer.PlanLimits
import build.zeros.core.composer.SuggestionMenu
import build.zeros.core.composer.Tile
import build.zeros.core.composer.WaitsFor

/** Everything the message field shows but the words, which are in [ComposerState]. */
public data class ComposerLook(
    val tiles: List<Tile> = emptyList(),
    /** Those of the tiles that were tapped in the photo panel, which gives each its number. */
    val photos: List<Uri> = emptyList(),
    /** What a tile that isn't on its way yet waits for. */
    val waitsFor: WaitsFor = WaitsFor.Turn,
    val hint: ComposerHint = ComposerHint.FollowUp,
    val send: SendLook = SendLook.Off,
    /** Null while no agent works. */
    val stop: StopLook? = null,
    /** A message that waits in the queue is in the field to be changed. */
    val isChanging: Boolean = false,
    /** What is being changed was sent before, and goes again. */
    val isSentAgain: Boolean = false,
    val agent: AgentLook = AgentLook(),
    /** What fits to an @, a / or a #. */
    val list: SuggestionMenu? = null,
    val problem: ComposerProblem? = null,
    val notice: ComposerNotice? = null,
    val dictation: DictationState = DictationState.Off(),
    /** A big file is on its way. Android shows it in a notification, if it may. */
    val takesLong: Boolean = false,
    /** Only an agent that runs can name them. */
    val tools: ChatTools.State = ChatTools.State(waitsForAgent = true),
    val context: ContextLook = ContextLook(),
    val planHint: PlanLimits.Limit? = null,
)

/** What the empty field says. */
public enum class ComposerHint { NewChat, FollowUp, Answer, Plan, Shared }

public enum class SendLook {
    /** There is nothing to send, or an upload failed. */
    Off,
    On,

    /** The message goes as soon as everything is in the workspace. A tap stops that. */
    Waits,
}

public enum class StopLook { Ready, Stopping }

/** What the next message runs with, and what else a person can choose. */
public data class AgentLook(
    val offered: OfferedAgents.State = OfferedAgents.State(),
    /** Null while no agent is set up. */
    val choice: AgentChoice? = null,
    /** A chat that has begun keeps its agent. Another one starts a new chat. */
    val keeps: String? = null,
    /** Faster answers for more money. Null where the model has no such switch. */
    val isFast: Boolean? =
        choice?.takeIf { offered.options?.model(it)?.supportsFast == true }?.let { it.speed?.isOn == true },
    val unavailable: String? = null,
    val showsMode: Boolean = true,
    val showsEffortValue: Boolean = true,
)

/** The card right above the field. */
public sealed interface ComposerProblem {
    /** More than one message can carry. */
    public data class LeftOut(
        val count: Int,
    ) : ComposerProblem

    public data class NoDictation(
        val problem: DictationProblem,
    ) : ComposerProblem
}

/** One short line at the top of the chat that goes by itself. */
public enum class ComposerNotice {
    /** A tile was taken away. A tap brings it back. */
    Removed,
    TooLarge,
    NotAllowed,
    NotFound,

    /** No app on this phone opens such a file, or shows the window that was asked for. */
    NoApp,
}
