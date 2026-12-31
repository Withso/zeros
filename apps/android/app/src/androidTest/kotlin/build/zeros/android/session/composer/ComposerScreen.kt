package build.zeros.android.session.composer

import android.content.ClipData
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.LayoutDirection
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.session.SessionSamples
import build.zeros.android.useAppWindow
import build.zeros.composer.ComposerLook
import build.zeros.composer.ComposerState
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.ComposerPill
import build.zeros.composer.field.ComposerField
import build.zeros.composer.intake.DropArea
import build.zeros.composer.intake.hasPhotoPanel
import build.zeros.composer.over.ComposerOver
import build.zeros.composer.over.dropVeil
import build.zeros.composer.voice.Dictation
import build.zeros.core.composer.Words
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosTheme
import build.zeros.session.SessionFrame
import build.zeros.session.SessionTitle

/** An open session with the real message field, on the phone of the drawings. */
internal class ComposerScreen(
    private val rule: AndroidComposeTestRule<*, out ComponentActivity>,
) {
    val samples = ComposerSamples(rule.activity)
    val actions = RecordedActions()
    val windows = FakeWindows(rule.activity)

    /** Null on a phone without a photo window that fits into the screen. */
    val photoWindow = if (hasPhotoPanel) FakePhotoWindow(rule.activity) else null
    var state by mutableStateOf(ComposerState())
    var look by mutableStateOf(ComposerLook(agent = ComposerSamples.agent))
    var title by mutableStateOf(SessionSamples.title)

    /** The messages above the field. */
    var scene by mutableStateOf(SessionSamples.finished)

    /** One that isn't opened from the field. */
    var sheet by mutableStateOf<(@Composable () -> Unit)?>(null)

    /** Less than the screen while another app stands beside it. */
    var height by mutableStateOf<Dp?>(null)
    var textSize by mutableStateOf<Float?>(null)

    /** As on a phone in Arabic or Hebrew. */
    var isFromRight by mutableStateOf(false)
    var canWrite by mutableStateOf(true)
    var controls by mutableStateOf<(@Composable () -> Unit)?>(null)

    /** The repository of the chat. */
    var home by mutableStateOf("")

    /** How high Android's keyboard stands. */
    var keyboard by mutableStateOf(0.dp)
    private lateinit var view: View
    private lateinit var beside: View

    fun show() {
        rule.useAppWindow()
        val onScreen = OnScreen(rule.activity)
        rule.setContent {
            val scope = rememberCoroutineScope()
            val dictation = remember { Dictation(ComposerSamples.silence, scope) {} }
            view = LocalView.current
            CompositionLocalProvider(
                LocalContext provides onScreen,
                LocalActivityResultRegistryOwner provides windows,
            ) {
                ZerosTheme {
                    OnPhone(keyboard) {
                        val height = height?.let { Modifier.height(it) } ?: Modifier.fillMaxHeight()
                        WithText(textSize) {
                            DropArea(state.drop, TestRules, actions::take, height) { Session(dictation) }
                        }
                    }
                }
            }
        }
        rule.runOnUiThread {
            beside = View(rule.activity)
            rule.activity.addContentView(beside, ViewGroup.LayoutParams(1, 1))
        }
    }

    @Composable
    private fun Session(dictation: Dictation) {
        SessionFrame(
            title = title,
            onBack = {},
            onSessions = {},
            onMore = {},
            isCovered = state.isCovered || sheet != null,
            veil = Modifier.dropVeil(state.drop),
            notice = if (canWrite) look.notice?.let { { ComposerPill(it, actions) } } else ({ ZerosPill("View only") }),
            above = { ComposerAbove(look, actions, dictation) },
            field =
                if (canWrite) {
                    { ComposerField(look, state, actions, dictation, home = home, content = controls) }
                } else {
                    null
                },
            low = { state.photosHeight },
            isWriting = state.isFocused || state.hasPhotos,
            over = {
                ComposerOver(look, state, actions, ComposerSamples.chats, photoWindow)
                sheet?.invoke()
            },
        ) { SessionSamples.Chat(it, scene) }
    }

    @Composable
    private fun WithText(
        size: Float?,
        content: @Composable () -> Unit,
    ) {
        when {
            size != null -> {
                DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(size), content)
            }

            isFromRight -> {
                DeviceConfigurationOverride(
                    DeviceConfigurationOverride.LayoutDirection(LayoutDirection.Rtl),
                    content,
                )
            }

            else -> {
                content()
            }
        }
    }

    /** A finger of another app that holds [clip]. */
    fun hold(clip: ClipData) = ForeignDrag(view, beside, clip)

    /** The cursor is in the field, behind [words], and the keyboard is up. */
    fun write(
        words: Words = Words(),
        look: ComposerLook = this.look,
        keyboard: Dp = KEYBOARD,
    ) {
        this.keyboard = keyboard
        this.look = look
        state = ComposerState(words)
        rule.waitForIdle()
        state.write()
        rule.waitForIdle()
    }

    fun write(
        text: String,
        look: ComposerLook = this.look,
    ) = write(Words(text), look)

    /** The field closed, as after a swipe back. */
    fun rest(
        look: ComposerLook = this.look,
        words: Words = Words(),
    ) {
        keyboard = 0.dp
        this.look = look
        state = ComposerState(words)
        rule.waitForIdle()
    }

    fun settle() = rule.waitForIdle()

    fun save(number: Int) = save("composer-${"$number".padStart(3, '0')}")

    fun save(name: String) {
        rule.waitForIdle()
        val roots = rule.onAllNodes(isRoot())
        val picture = roots[0].captureToImage().asAndroidBitmap()
        // The handles of the words have windows of their own.
        val others =
            roots
                .fetchSemanticsNodes()
                .map {
                    (it.root as ViewRootForTest).view
                }.filter { it.rootView !== view.rootView }
        Screenshots.save(if (others.isEmpty()) picture else picture.with(others), name)
    }

    private fun Bitmap.with(windows: List<View>): Bitmap {
        val all = copy(Bitmap.Config.ARGB_8888, true)
        rule.runOnUiThread {
            for (window in windows) {
                val (x, y) = IntArray(2).also(window::getLocationOnScreen)
                Canvas(all).run {
                    translate(x.toFloat(), y.toFloat())
                    window.draw(this)
                }
            }
        }
        return all
    }

    companion object {
        val KEYBOARD = 281.dp
        val asleep = SessionTitle(SessionSamples.title.name, "zeros · Asleep")
    }
}
