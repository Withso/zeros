package build.zeros.composer

import androidx.compose.animation.core.Animatable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.composer.intake.DropState
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Pill
import build.zeros.core.composer.PillContents
import build.zeros.core.composer.Words
import build.zeros.core.link.LinkState
import build.zeros.design.ZerosMenuAnchor
import kotlinx.coroutines.flow.StateFlow

/** What a person does with the field right now: the words, the cursor, and the menu or sheet that is open. */
@Stable
public class ComposerState(
    words: Words = Words(),
) {
    public val words: WrittenWords = WrittenWords(words)

    /** What another app holds over the chat. */
    public val drop: DropState = DropState()

    /** What lies over the screen. */
    internal var over: Over? by mutableStateOf(null)

    public val isAddingChats: Boolean get() = over is Over.Chats

    /** A menu, a sheet or an opened picture is there, so nothing below it can be reached. */
    public val isCovered: Boolean
        get() =
            when (val shown = over) {
                null -> false
                is Over.Photos -> shown.isWhole
                else -> true
            }

    /** The photo picker is open, either docked above the keyboard inset or expanded. */
    public val hasPhotos: Boolean
        get() = over is Over.Photos

    /** How far the photos reach up from the end of the screen now, also on their way up and down, in dp. */
    internal val rise = Animatable(0f)

    /** The room that the photos take at the end of the screen. The field stands on it. */
    public val photosHeight: Dp
        get() = rise.value.dp

    /** The cursor is in the field. */
    public var isFocused: Boolean by mutableStateOf(false)
        internal set

    /** The field has the whole height above the keyboard. */
    internal var isTall by mutableStateOf(false)

    /** The row of buttons has no room for the mode, so the + menu has it. */
    internal var isModeInMenu by mutableStateOf(false)

    internal val focus = FocusRequester()
    internal val plusMenu = ZerosMenuAnchor()
    internal val agentMenu = ZerosMenuAnchor(MENU_GAP, offsetX = (-4).dp)
    internal val modeMenu = ZerosMenuAnchor(MENU_GAP, offsetX = (-4).dp)
    internal val tileMenu = ZerosMenuAnchor(20.dp, canCoverButton = true)
    internal val pillMenu = ZerosMenuAnchor(MENU_GAP)

    /** The cursor goes into the field, and the keyboard comes. */
    public fun write() {
        over = null
        isWanted = true
    }

    /** The field takes the cursor as soon as it is on the screen. */
    internal var isWanted by mutableStateOf(false)

    /** The person was writing when the screen went away. Before Android closes a screen, it takes the cursor out. */
    internal var wasWriting = false
        private set

    internal fun pause() {
        wasWriting = isFocused && over == null
    }
}

/** One at a time. */
internal sealed interface Over {
    data object Plus : Over

    data class Agent(
        val page: AgentPage = AgentPage.Models,
        val onModel: ((AgentChoice) -> Unit)? = null,
    ) : Over

    data object Mode : Over

    data class OnTile(
        val id: String,
    ) : Over

    class Reference(
        val pill: Pill,
        val wasWriting: Boolean,
        val connection: StateFlow<LinkState>,
        val read: suspend () -> PillContents,
    ) : Over

    data class OnPill(
        val index: Int,
    ) : Over

    data class Photos(
        /** Up to the top of the screen. */
        val isWhole: Boolean = false,
    ) : Over

    data object Chats : Over

    /** What the agent may use besides the files. */
    data object Tools : Over

    /** How full the chat is. */
    data object Context : Over

    /** A picture or a film, large. */
    data class Picture(
        val id: String,
    ) : Over

    /** The words of a tile. */
    data class Text(
        val id: String,
    ) : Over
}

internal enum class AgentPage { Models, Agents, Efforts }

private val MENU_GAP = 32.dp
