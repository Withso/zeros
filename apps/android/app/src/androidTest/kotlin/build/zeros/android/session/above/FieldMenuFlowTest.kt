package build.zeros.android.session.above

import android.content.ClipData
import android.content.ClipboardManager
import android.os.SystemClock
import android.util.Base64
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.pressBack
import build.zeros.android.session.composer.FILM
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FieldMenuFlowTest : AboveFlow() {
    private val other =
        OtherApp(
            InstrumentationRegistry
                .getInstrumentation()
                .targetContext.cacheDir
                .resolve("field-files"),
        )

    init {
        app.resolver = other.resolver
    }

    private val clipboard get() = requireNotNull(compose.activity.getSystemService(ClipboardManager::class.java))
    private val words get() = field.fetchSemanticsNode().config[SemanticsProperties.EditableText].text

    private fun begin(text: String = "match the easing") {
        open()
        write(text)
        app.keyboard = 280.dp
        compose.waitForIdle()
        fieldTop = field.getUnclippedBoundsInRoot().top - 13.dp
    }

    private fun save(number: Int) = Screenshots.save(compose.pictureWithDialogs(), "composer-0$number")

    private var fieldTop = 0.dp

    private fun menu(
        number: Int,
        gap: Dp = 32.dp,
        action: () -> Unit,
    ): Dp {
        action()
        val card = SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)
        waitFor(card)
        compose.mainClock.advanceTimeBy(600)
        save(number)
        val bounds = compose.onNode(card).getUnclippedBoundsInRoot()
        assertEquals(gap.value, (fieldTop - bounds.bottom).value, 1f)
        when (number) {
            65, 66, 70, 71, 72 -> {
                assertEquals(49f, bounds.left.value, 1f)
            }

            68 -> {
                val right = compose.onAllNodes(isRoot())[0].getUnclippedBoundsInRoot().right
                assertEquals(16f, (right - bounds.right).value, 1f)
            }
        }
        return bounds.left
    }

    private fun model() {
        compose.onNodeWithText("Opus 5.6 High").performClick()
    }

    @Test
    fun models() {
        begin()
        menu(65) { model() }
    }

    @Test
    fun effort() {
        begin()
        model()
        menu(66) { compose.onNodeWithText("Effort", substring = true).performClick() }
    }

    @Test
    fun mode() {
        begin()
        menu(68) { compose.onNodeWithText("Full access").performClick() }
    }

    @Test
    fun agents() {
        begin()
        model()
        menu(70) { compose.onNodeWithText("Claude Code").performClick() }
    }

    @Test
    fun anAgentThatIsNotSetUp() {
        val options = app.cloud.routes.getValue(OPTIONS)
        app.cloud.routes[OPTIONS] = {
            val reply = options(it)
            val agents =
                reply.getValue("agents").jsonArray.map { item ->
                    val agent = item.jsonObject
                    if (agent["id"] != JsonPrimitive("cursor")) return@map agent
                    JsonObject(
                        agent +
                            mapOf(
                                "available" to JsonPrimitive(false),
                                "defaultModel" to JsonNull,
                                "models" to JsonArray(emptyList()),
                            ),
                    )
                }
            JsonObject(reply + ("agents" to JsonArray(agents)))
        }
        begin()
        model()
        menu(71) {
            compose.onNodeWithText("Claude Code").performClick()
            compose.onNodeWithText("Not set up", substring = true).assertIsDisplayed()
        }
    }

    @Test
    fun modelsAreMissing() {
        app.cloud.routes[OPTIONS] = { throw SampleRefusal(500, "INTERNAL_ERROR") }
        begin()
        menu(72) {
            model()
            waitFor(hasText("Couldn’t load models"))
        }
    }

    private fun file() {
        begin("use @run-stream")
        val row = hasText("run-stream.tsx") and !hasSetTextAction()
        waitFor(row)
        compose.onNode(row).performClick()
        compose.waitForIdle()
    }

    @Test
    fun aPill() {
        file()
        val layouts = mutableListOf<TextLayoutResult>()
        val line = field.fetchSemanticsNode()
        assertEquals(true, line.config[SemanticsActions.GetTextLayoutResult].action?.invoke(layouts))
        val pill =
            with(line.layoutInfo.density) {
                (line.boundsInRoot.left + layouts.single().getBoundingBox("use ".length + 1).left).toDp() + 1.dp
            }
        val left =
            menu(62) {
                field.performTouchInput { longClick(percentOffset(.22f, .5f)) }
                compose.onNodeWithText("Copy path").assertIsDisplayed()
            }
        assertEquals(16f, (pill - left).value, 1f)
    }

    @Test
    fun copyingAPillGivesOtherAppsAPlainPath() {
        file()
        val before = words
        val raw = field.fetchSemanticsNode().config[SemanticsProperties.InputText].text
        field.performTextInputSelection(TextRange(0, raw.length))
        save(64)
        field.performSemanticsAction(SemanticsActions.CopyText)
        compose.waitForIdle()
        val copied =
            clipboard.primaryClip
                ?.getItemAt(0)
                ?.text
                .toString()
        assertEquals("use desktop/src/renderer/shared/ui/run-stream.tsx", copied.trimEnd())
        SystemClock.sleep(1_000)
        app.keyboard = 0.dp
        app.closeKeyboard()
        compose.onNodeWithText(workspace.name).performClick()
        compose.onNodeWithText(workspace.chats[1].title).performClick()
        waitFor(hasText("zeros · Snapshots on both phones"))
        field.performClick()
        field.performSemanticsAction(SemanticsActions.PasteText)
        assertEquals(before, words)
    }

    private fun paste(
        name: String,
        bytes: ByteArray,
        count: Int,
    ) {
        val kind = if (name.endsWith(".mp4")) "video/mp4" else "text/plain"
        val uri = other.offer(bytes, name, kind).uri
        val clip = ClipData.newUri(other.resolver, name, uri)
        repeat(count - 1) { clip.addItem(ClipData.Item(uri)) }
        clipboard.setPrimaryClip(clip)
        field.performSemanticsAction(SemanticsActions.PasteText)
    }

    private fun openWithoutCursor(
        query: String,
        label: String,
        opened: String,
    ) {
        begin("use $query")
        val row = hasText(label) and !hasSetTextAction()
        waitFor(row)
        compose.onNode(row).performClick()
        paste("note.txt", byteArrayOf(65), 1)
        val draft = words
        SystemClock.sleep(1_000)
        app.keyboard = 0.dp
        app.closeKeyboard()
        field.assertIsNotFocused()
        field.performTouchInput { longClick(percentOffset(.18f, .5f)) }
        compose.onNodeWithText("Open").performClick()
        waitFor(hasText(opened))
        compose.pressBack()
        field.assertIsNotFocused()
        assertEquals(draft, words)
    }

    @Test
    fun aFolderReturnsWithoutACursor() = openWithoutCursor("@load", "loading/", "loader.tsx")

    @Test
    fun aFileReturnsWithoutACursor() = openWithoutCursor("@run-stream", "run-stream.tsx", "run-stream.tsx")

    @Test
    fun aReviewReturnsWithoutACursor() = openWithoutCursor("#412", "#412", "run-stream into main")

    @Test
    fun aFilm() {
        begin()
        paste("steps.mp4", Base64.decode(FILM, Base64.DEFAULT), 1)
        val tile =
            SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick) and
                hasContentDescription("steps.mp4", substring = true)
        waitFor(tile)
        fieldTop = compose.onNode(tile).getUnclippedBoundsInRoot().top - 13.dp
        menu(38, gap = 20.dp) {
            compose.onNode(tile).performSemanticsAction(SemanticsActions.OnLongClick)
            compose.onNodeWithText("Use as pictures").assertIsDisplayed()
        }
    }

    @Test
    fun writingOnOrClosingDismissesTheWarning() {
        begin()
        val warning = "1 file was left out"
        paste("note.txt", byteArrayOf(65), 101)
        waitFor(hasText(warning))
        save(50)
        field.performTextInputSelection(TextRange(0))
        compose.onNodeWithText(warning).assertIsDisplayed()
        press("Close")
        compose.onNodeWithText(warning).assertDoesNotExist()
        paste("note.txt", byteArrayOf(65), 1)
        waitFor(hasText(warning))
        write(" again")
        compose.onNodeWithText(warning).assertDoesNotExist()
    }

    private companion object {
        const val OPTIONS = "GET /v1/cloud-v2/workspaces/{id}/agent-options"
    }
}
