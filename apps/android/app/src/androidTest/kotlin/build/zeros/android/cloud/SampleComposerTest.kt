package build.zeros.android.cloud

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.core.composer.ComposerLink
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.SuggestionList
import build.zeros.core.composer.SuggestionPlace
import build.zeros.core.composer.Suggestions
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileFiles
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Uploads
import build.zeros.core.composer.Words
import build.zeros.core.home.AccountPlace
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Clock

/** The server in memory answers everything the message field asks of the real one. */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(AndroidJUnit4::class)
class SampleComposerTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val screen by lazy {
        CoroutineScope(SupervisorJob() + StandardTestDispatcher(compose.mainClock.scheduler))
    }
    private lateinit var link: ComposerLink

    @Before
    fun open() {
        app.start()
        app.waitUntil { app.home.place.value is AccountPlace.Inside }
        link = (app.home.place.value as AccountPlace.Inside).home.composerLink(workspace.id)
        screen.launch { link.stayOpen() }
        app.waitUntil { link.link.state.value == LinkState.Open }
    }

    @After
    fun leave() = screen.cancel()

    @Test
    fun aFileArrivesInParts() {
        val size = 2_500_000
        val content = TileContent.File("rows.png", "image/png", size.toLong(), "rows.png")
        val files = TileFiles { _, offset, length -> if (offset + length <= size) ByteArray(length) else null }
        val uploads = Uploads(workspace.id, link.link, files, screen)
        uploads.keep("message", listOf(Tile("photo", content)))
        app.waitUntil { uploads.states.value["photo"] is TileState.Ready }
        assertEquals(
            TileState.Ready(
                ".context/attachments/photo/rows.png",
                "/workspace/.context/attachments/photo/rows.png",
            ),
            uploads.states.value["photo"],
        )
    }

    @Test
    fun theListsAndTheModelsAreThere() {
        val place = SuggestionPlace(SampleAccount.ORGANIZATION, workspace.id)
        val lists = Suggestions(place, link, screen, Clock.systemUTC())
        lists.agent = "claude"
        val rows = { (lists.menu.value?.list as? SuggestionList.Rows)?.rows.orEmpty().map { it.title.text } }
        for ((typed, row) in listOf("@RunStream" to "RunStream.kt", "/rev" to "review", "#412" to "412")) {
            lists.follow(EditedWords(Words(typed), typed.length))
            app.waitUntil { rows().any { it.contains(row, ignoreCase = true) } }
        }

        val options = screen.async { link.agentOptions() }
        app.waitUntil { options.isCompleted }
        assertEquals(listOf("claude", "codex", "cursor"), options.getCompleted().agents.map { it.id })
    }
}
