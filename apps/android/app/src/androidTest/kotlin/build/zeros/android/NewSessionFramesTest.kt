package build.zeros.android

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.session.composer.ComposerSamples
import build.zeros.android.session.composer.FakeEars
import build.zeros.android.session.composer.FakeWindows
import build.zeros.android.session.composer.OtherApp
import build.zeros.composer.voice.Heard
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class NewSessionFramesTest {
    private val stage = CreationStage()

    @get:Rule val rules = stage.rules

    @Test
    fun homeToModelMenu() =
        with(stage) {
            start()
            see(cloud.running.name)
            see(hint)
            screenshot("new-001", keyboard = false)
            write("")
            see("zeros")
            button("Send").assertIsNotEnabled()
            screenshot("new-002")
            field().performTextInput(words)
            ready()
            screenshot("new-003")
            tap("zeros")
            see("Project, zeros")
            screenshot("new-078")
            tap("Model")
            see("Effort")
            screenshot("new-008")
        }

    @Test
    fun savedDraftOnHome() =
        with(stage) {
            start()
            write()
            ready()
            button("Close").performClick()
            see(words)
            screenshot("new-010", keyboard = false)
        }

    @Test
    fun longMessage() =
        with(stage) {
            start()
            write(
                words + ". Today it has an icon, a title and two sentences, and nobody reads them. " +
                    "Keep the icon only in Search. Use the same line on Home, in a chat and in the list of files, " +
                    "in the grey that we already have. If a button is needed, only one, small, below the line.",
            )
            ready()
            screenshot("new-005")
        }

    @Test
    fun largestText() =
        with(stage) {
            app.fontScale = 2f
            start()
            write()
            ready()
            screenshot("new-011")
        }

    @Test
    fun photographAndDocument() =
        with(stage) {
            val source = OtherApp(compose.activity.cacheDir)
            app.resolver = source.resolver
            val picture = File(ComposerSamples(compose.activity).screenshot).readBytes()
            val photo = source.offer(picture, "photo.png", "image/png")
            val document = source.offer("Notes\n".repeat(340).toByteArray(), "words.md", "text/markdown")
            setup.windows = FakeWindows(compose.activity).apply { chosen = listOf(photo.uri, document.uri) }
            start()
            write("$words, like in this picture")
            button("Add photos or files").performClick()
            tap("Files")
            val files = compose.onAllNodes(hasContentDescription("words.md", substring = true))
            app.waitUntil { files.fetchSemanticsNodes().any { it.layoutInfo.isPlaced } }
            ready()
            screenshot("new-006")
        }

    @Test
    fun listeningFromHome() =
        with(stage) {
            val microphone = FakeEars()
            setup.ears = microphone
            setup.windows = FakeWindows(compose.activity).apply { allows = true }
            start()
            see(hint)
            button("Dictate").performClick()
            microphone.hear(Heard.Ready, Heard.Words("make the empty state", true), Heard.Words("one short", false))
            button("Done").assertIsDisplayed()
            repeat(32) { microphone.hear(Heard.Loudness(0.2f + (it * 7 % 13) / 18f)) }
            compose.mainClock.advanceTimeBy(4000)
            screenshot("new-007", keyboard = false)
        }

    private fun CreationStage.projects() {
        setup.projects =
            listOf(
                project,
                SampleProject("Zeros-Internal"),
                SampleProject("Mobile", listOf("sample/mobile-ios", "sample/mobile-android", "sample/mobile-api")),
                SampleProject("docs", personal = true),
            )
    }

    private fun CreationStage.projectMenu() {
        tap("Choose project")
        tap("zeros")
        ready()
        tap("zeros")
        tap("Project")
        see("All projects")
    }

    @Test
    fun firstChoiceAndRecentProjects() =
        with(stage) {
            projects()
            start()
            write()
            see("Choose project")
            button("Send").assertIsNotEnabled()
            screenshot("new-004")
            projectMenu()
            screenshot("new-012")
        }

    @Test
    fun searchAllProjects() =
        with(stage) {
            projects()
            setup.projects = setup.projects.toMutableList().apply { add(2, SampleProject("website")) }
            start()
            write()
            projectMenu()
            tap("All projects")
            see("Only you")
            screenshot("new-013", keyboard = false)
            field().performTextInput("webiste")
            see("No project found.")
            screenshot("new-014")
        }

    @Test
    fun chooseOneOfSeveralBranches() =
        with(stage) {
            projects()
            start()
            write("use the same empty state in both apps")
            tap("Choose project")
            tap("Mobile")
            ready()
            tap("Mobile")
            see("Start from, 3 repositories")
            screenshot("new-015")
            app.keyboard = 0.dp
            tap("Start from")
            tap("mobile-android")
            tap("new-loader")
            see("new-loader")
            screenshot("new-016", keyboard = false)
        }

    @Test
    fun repositoryNotAvailable() =
        with(stage) {
            projects()
            setup.denied = "sample/mobile-api"
            start()
            write()
            projectMenu()
            see("Mobile, No access to mobile-api")
            screenshot("new-017")
        }

    @Test
    fun noProjects() =
        with(stage) {
            setup.projects = emptyList()
            start()
            write()
            blocked("No project yet. Add one in Zeros on your Mac.")
            screenshot("new-018")
        }

    @Test
    fun loadingProjectsAndRetry() =
        with(stage) {
            val reply = CompletableDeferred<Unit>()
            start {
                cloud.routes[SampleCreation.PROJECTS] = {
                    reply.await()
                    throw SampleRefusal(503, "unavailable")
                }
            }
            write()
            tap("Choose project")
            button("Loading projects").assertExists()
            screenshot("new-019")
            app.keyboard = 0.dp
            reply.complete(Unit)
            see("Couldn’t load projects.")
            screenshot("new-020", keyboard = false)
        }

    private fun CreationStage.branches(selection: String = "zeros") {
        ready()
        tap(selection)
        tap("Start from")
        see("Branches")
    }

    @Test
    fun branchListAndSearch() =
        with(stage) {
            start()
            write()
            branches()
            see("new-loader")
            screenshot("new-021", keyboard = false)
            field().performTextInput("new-laoder")
            see("No branch found.")
            screenshot("new-025")
            app.fontScale = 2f
            screenshot("new-025-large")
        }

    @Test
    fun continueReview() =
        with(stage) {
            start()
            write("fix what the review says")
            branches()
            tap("Pull requests")
            see("Quieter loaders")
            screenshot("new-022", keyboard = false)
            tap("Quieter loaders")
            see("zeros · #214")
            screenshot("new-023")
        }

    @Test
    fun reviewFromAFork() =
        with(stage) {
            setup.fork = "External change"
            start()
            write("fix what the review says")
            branches()
            tap("Pull requests")
            see("Pull requests from forks aren’t supported yet.")
            screenshot("new-024", keyboard = false)
        }

    @Test
    fun mergeDestination() =
        with(stage) {
            start()
            write()
            branches()
            tap("new-loader")
            branches("zeros · new-loader")
            tap("Merge into")
            button("Back").assertIsDisplayed()
            see("release/1.4")
            screenshot("new-026", keyboard = false)
        }

    @Test
    fun cannotReadBranches() =
        with(stage) {
            start {
                val repository = project.repos.single()
                cloud.routes["GET ${SampleCreation.BASE}/github/repositories/$repository/branches"] = {
                    throw SampleRefusal(503, "unavailable")
                }
            }
            write()
            branches()
            see("Couldn’t load branches.")
            screenshot("new-027", keyboard = false)
        }

    @Test
    fun branchRemovedBeforeSending() =
        with(stage) {
            val fields =
                buildJsonObject {
                    putJsonObject("details") {
                        put("repository", project.repos.single())
                        put("branch", "new-loader")
                    }
                }
            start {
                cloud.routes[create] = {
                    throw SampleRefusal(
                        404,
                        "repository_branch_not_found",
                        fields = fields,
                    )
                }
            }
            write()
            branches()
            tap("new-loader")
            ready()
            button("Send").performClick()
            blocked("Branch new-loader is gone.")
            field().assertTextContains(words)
            screenshot("new-028")
        }
}
