package build.zeros.android

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.coroutines.awaitCancellation
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

/** One phone and account per test, including when instrumentation splits the tests between devices. */
internal class CreationStage {
    val compose = createAndroidComposeRule<ComponentActivity>()
    val app = SampleApp(compose)
    val rules: TestRule = RuleChain.outerRule(compose).around(app)
    val cloud = app.cloud
    val project = SampleProject("zeros", listOf(cloud.running.repository))
    val setup =
        SampleCreation().apply {
            projects = listOf(project)
            branches = listOf("main", "new-loader", "quieter-loaders", "release/1.4", "fix/dictation")
            pulls = listOf("Quieter loaders", "Bottom bar on tablets", "Names of the states")
        }
    val words = "make the empty state one short line"
    val hint = "Plan, ask, build…"
    val create = "POST /v1/cloud-v2/workspaces"
    val startedAt = cloud.running.updatedAt.plusSeconds(20 * 60)
    private var elapsed = 0L
    private val clock =
        object : Clock() {
            override fun instant(): Instant = startedAt.plusSeconds(elapsed)

            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = Clock.fixed(instant(), zone)
        }

    fun field() = compose.onNode(hasSetTextAction())

    fun button(label: String) = compose.onNodeWithContentDescription(label)

    fun text(value: String) = compose.onNodeWithText(value)

    fun see(value: String) {
        app.waitUntil { text(value).isDisplayed() }
    }

    fun tap(label: String) {
        compose.onNodeWithText(label, substring = label in setOf("Project", "Start from", "Model")).performClick()
    }

    fun start(configure: () -> Unit = {}) {
        setup.install(cloud)
        cloud.routes[create] = { awaitCancellation() }
        configure()
        app.clock = clock
        app.start()
    }

    fun write(message: String = words) {
        see(hint)
        tap(hint)
        app.waitUntil { field().isDisplayed() }
        if (message.isNotEmpty()) field().performTextInput(message)
    }

    fun ready() {
        val send = compose.onNode(hasContentDescription("Send") and isEnabled())
        app.waitUntil { send.isDisplayed() }
    }

    fun hold() {
        ready()
        button("Send").performSemanticsAction(SemanticsActions.OnLongClick)
        see("Create without sending")
    }

    fun begin() {
        ready()
        button("Send").performClick()
        see("New workspace")
    }

    fun at(
        seconds: Long,
        line: String,
    ) {
        compose.runOnIdle { elapsed = seconds }
        compose.mainClock.advanceTimeBy(1000)
        see(line)
    }

    fun blocked(line: String) {
        see(line)
        button("Send").assertIsNotEnabled()
    }

    fun screenshot(
        name: String,
        keyboard: Boolean = true,
    ) {
        app.keyboard = if (keyboard) 281.dp else 0.dp
        Screenshots.save(compose.pictureWithDialogs(), name)
    }
}
