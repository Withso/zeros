package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.SemanticsNodeInteractionCollection
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.session.SessionSamples
import build.zeros.android.useAppWindow
import build.zeros.design.ZerosTheme
import build.zeros.session.SessionFrame
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.AboveMenuLayer

/** The phone of the drawings with an open session, and room for cards on its message field. */
internal class AboveStage(
    private val compose: AndroidComposeTestRule<*, out ComponentActivity>,
    /** What the session is doing. */
    var behind: SessionSamples.Scene = SessionSamples.running,
) {
    private class Scene(
        val menu: AboveMenu,
        val notice: (@Composable () -> Unit)?,
        val behind: SessionSamples.Scene,
        val field: () -> (@Composable () -> Unit)?,
        val cards: @Composable ColumnScope.() -> Unit,
    )

    private var scene by mutableStateOf<Scene?>(null)
    private var keyboard by mutableStateOf(0.dp)

    /** In place of the small text of the drawings. */
    var fontScale by mutableStateOf<Float?>(null)

    fun open() {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                OnPhone(keyboard) {
                    val density = LocalDensity.current
                    val shown = Density(density.density, fontScale ?: density.fontScale)
                    CompositionLocalProvider(LocalDensity provides shown) { scene?.let { Frame(it) } }
                }
            }
        }
    }

    @Composable
    private fun Frame(scene: Scene) {
        SessionFrame(
            title = SessionSamples.title.copy(mark = scene.behind.mark),
            onBack = {},
            onSessions = {},
            onMore = {},
            isCovered = scene.menu.isOpen,
            notice = scene.notice,
            // Nothing of the card before stays, such as the light of its last tap.
            above = { key(scene) { Column(Modifier.testTag(CARDS)) { scene.cards(this) } } },
            field = scene.field(),
            over = { AboveMenuLayer(scene.menu) },
        ) { SessionSamples.Chat(it, scene.behind) }
    }

    /** Puts [cards] there that have stood long enough to be pressed, unless they are [isNew]. */
    fun show(
        isNew: Boolean = false,
        menu: AboveMenu = AboveMenu(),
        /** The person writes this in the message field. */
        words: String? = null,
        isChanging: Boolean = false,
        isFull: Boolean = false,
        notice: (@Composable () -> Unit)? = null,
        cards: @Composable ColumnScope.() -> Unit,
    ) {
        val behind = behind
        show(isNew, menu, if (words == null) 0.dp else KEYBOARD, notice, cards) {
            { SessionSamples.Field(behind.stop, words, isChanging, isPlan = behind.isPlan, isFull = isFull) }
        }
    }

    /** With another [field], or without one. */
    fun show(
        isNew: Boolean,
        menu: AboveMenu,
        keyboard: Dp,
        notice: (@Composable () -> Unit)? = null,
        cards: @Composable ColumnScope.() -> Unit,
        field: () -> (@Composable () -> Unit)?,
    ) {
        this.keyboard = keyboard
        scene = Scene(menu, notice, behind, field, cards)
        compose.waitForIdle()
        if (!isNew) letStand()
    }

    /** What can be written in, in the cards. */
    fun input(): SemanticsNodeInteraction = compose.onNode(hasSetTextAction() and isInCards)

    fun letStand() = compose.mainClock.advanceTimeBy(STILL)

    fun press(word: String) {
        compose.onNode(hasText(word) and hasClickAction()).performClick()
        compose.waitForIdle()
    }

    val isInCards = hasAnyAncestor(hasTestTag(CARDS))

    /** Everything in the cards that can be pressed. */
    fun buttons(): SemanticsNodeInteractionCollection = compose.onAllNodes(hasClickAction() and isInCards)

    /** The icon called [name] in the cards. */
    fun icon(name: String): SemanticsNodeInteraction = compose.onNode(hasContentDescription(name) and isInCards)

    /** `session-045` or `composer-082`, with or without more behind it, is laid beside that drawing. */
    fun screenshot(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), name)
    }

    companion object {
        /** How high the keyboard of the drawings is. */
        val KEYBOARD = 281.dp

        private const val STILL = 600L
        private const val CARDS = "cards"
    }
}
