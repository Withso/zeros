package build.zeros.android.session.above

import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleChange
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.put
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FolderFlowTest : AboveFlow() {
    @Test
    fun theSizeKeepsItsSpaceBesideALongName() {
        val file = JsonPrimitive("docs/" + "a".repeat(110) + ".md")
        app.cloud.operations["file.tree"] = { _, request ->
            buildJsonObject {
                put("files", JsonArray(listOf(file)))
                if ("sizePaths" in request) put("sizes", JsonArray(listOf(JsonPrimitive(2000))))
            }
        }
        open()
        write("@docs/")
        waitFor(hasText("2 KB"))
        val size = compose.onNodeWithText("2 KB", useUnmergedTree = true)
        assertTrue(size.fetchSemanticsNode().boundsInRoot.width > 0)
    }

    @Test
    fun onlyScrollingAsksForTheFilesFurtherUp() {
        val paths = (1..16).map { JsonPrimitive("docs/file-${it.toString().padStart(2, '0')}.md") }
        val seen = mutableSetOf<JsonPrimitive>()
        app.cloud.operations["file.tree"] = { _, request ->
            val visible = request["sizePaths"]?.jsonArray
            buildJsonObject {
                put("files", visible ?: JsonArray(paths))
                if (visible != null) {
                    val names = visible.filterIsInstance<JsonPrimitive>()
                    seen.addAll(names)
                    put("sizes", JsonArray(names.map { JsonPrimitive(1000 * (paths.indexOf(it) + 1)) }))
                }
            }
        }
        open()
        write("@docs/")
        waitFor(hasText("1 KB"))
        assertTrue(paths[6] !in seen)
        val menu = hasScrollToIndexAction() and hasAnyDescendant(hasText("The whole folder"))
        compose.onNode(menu).performScrollToIndex(7)
        waitFor(hasText("7 KB"))
        assertTrue(paths[6] in seen)
    }

    @Test
    fun sizesFollowOnlyVisibleFiles() {
        val folder = listOf("docs/run-order.md", "docs/menu-rules.md")
        var first = 2000
        app.cloud.operations["file.tree"] = { _, request ->
            val visible = request["sizePaths"]?.jsonArray
            buildJsonObject {
                val all = folder + "docs/pictures/one.png"
                put("files", visible ?: JsonArray(all.map(::JsonPrimitive)))
                if (visible != null) {
                    assertTrue(visible.all { it in all.map(::JsonPrimitive) })
                    val sizes =
                        visible.map {
                            when (it) {
                                JsonPrimitive(folder.first()) -> JsonPrimitive(first)
                                JsonPrimitive(folder.last()) -> JsonPrimitive(4000)
                                else -> kotlinx.serialization.json.JsonNull
                            }
                        }
                    put("sizes", JsonArray(sizes))
                }
            }
        }
        open()
        write("compare it with @docs/")
        app.keyboard = 281.dp
        waitFor(hasText("2 KB"))
        waitFor(hasText("4 KB"))
        compose.onNodeWithText("docs/pictures/one.png").assertDoesNotExist()
        val firstRow = compose.onNodeWithText(folder.first()).fetchSemanticsNode()
        val secondRow = compose.onNodeWithText(folder.last()).fetchSemanticsNode()
        assertTrue(firstRow.boundsInRoot.top < secondRow.boundsInRoot.top)
        Screenshots.save(compose.pictureWithDialogs(), "composer-056-folder")
        compose.runOnIdle {
            first = 3000
            app.cloud.git.write(workspace, SampleChange.new(folder.first(), "changed"))
        }
        waitFor(hasText("3 KB"))
    }
}
