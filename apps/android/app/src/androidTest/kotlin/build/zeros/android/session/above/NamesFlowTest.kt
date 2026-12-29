package build.zeros.android.session.above

import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleChange
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.putJsonArray
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(AndroidJUnit4::class)
class NamesFlowTest : AboveFlow() {
    @Test
    fun typingWhileTheFirstListIsOnItsWay() {
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var finish: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") == "file.tree") {
                finish = { answer(frame) }
            } else {
                answer(frame)
            }
        }
        open()
        app.waitUntil { finish != null }
        write("compare it with @")
        app.keyboard = 281.dp
        waitFor(hasContentDescription("Loading"))
        Screenshots.save(compose.pictureWithDialogs(), "composer-053-loading")
        field.performTextInput("run-stream")
        compose.runOnIdle {
            app.cloud.answers["WORKSPACE_REQUEST"] = answer
            checkNotNull(finish).invoke()
        }
        waitFor(hasText("run-stream.tsx"))
    }

    @Test
    fun theFirstListAlreadyKnowsAboutAnEdit() {
        val reads = AtomicInteger()
        val changed = AtomicBoolean()
        app.cloud.operations["file.tree"] = { _, _ ->
            val file = if (changed.get()) "after.kt" else "before.kt"
            reads.incrementAndGet()
            buildJsonObject { putJsonArray("files") { add(JsonPrimitive(file)) } }
        }
        open()
        app.waitUntil { reads.get() > 0 }
        val before = reads.get()
        changed.set(true)
        app.cloud.git.write(workspace, SampleChange.new("after.kt", ""))
        app.waitUntil { reads.get() > before }
        write("find @")
        app.keyboard = 281.dp
        waitFor(hasText("after.kt"))
        Screenshots.save(compose.pictureWithDialogs(), "composer-053-names")
    }
}
