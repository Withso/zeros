package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.home.PullRequestState
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class SuggestionsTest {
    private companion object {
        const val KEY = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
    }

    private class Phone(
        private val test: TestScope,
        repositories: Map<String, String> = emptyMap(),
    ) : SuggestionSource {
        override val state = MutableStateFlow(LinkState.Open)
        var now: Instant = Instant.ofEpochSecond(1_766_000_000)
        val asked = mutableListOf<String>()

        /** By what was asked. Any other request waits until [answer] is called. */
        var files: (String) -> String? = { null }
        var skills: String? = """{"skills":[]}"""
        var pullRequests: String? = """{"result":[]}"""
        private val waiting = ArrayDeque<CompletableDeferred<String>>()

        val lists =
            Suggestions(
                SuggestionPlace(
                    organizationId = "11111111-1111-4111-8111-111111111111",
                    workspaceId = "22222222-2222-4222-8222-222222222222",
                    checkoutPath = "/home/user/zeros",
                    repositories = repositories,
                ),
                this,
                test.backgroundScope,
                object : Clock() {
                    override fun getZone(): ZoneId = ZoneOffset.UTC

                    override fun withZone(zone: ZoneId): Clock = this

                    override fun instant(): Instant = now
                },
            )

        override suspend fun ask(
            operation: String,
            parameters: JsonObject,
        ): JsonElement {
            asked += "$operation $parameters"
            val answer = if (operation == "file.tree") files(parameters.toString()) else skills
            return read(answer)
        }

        override suspend fun openPulls(
            organizationId: String,
            repository: String,
        ): JsonObject = error("No repository")

        override suspend fun askGithub(body: JsonObject): JsonElement {
            asked += "$body"
            return read(pullRequests)
        }

        private suspend fun read(answer: String?): JsonElement =
            WireJson.parseToJsonElement(
                (answer ?: CompletableDeferred<String>().also(waiting::add).await()).also {
                    if (it == "broken") throw CloudFailure(CloudFailure.Reason.Unreachable)
                },
            )

        fun answer(text: String) {
            waiting.removeFirst().complete(text)
            test.runCurrent()
        }

        fun breakOff() {
            waiting.removeFirst().cancel(CancellationException("The connection ended"))
            test.runCurrent()
        }

        fun type(
            text: String,
            cursor: Int = text.length,
        ): SuggestionList? {
            lists.follow(EditedWords(Words(text), cursor))
            test.runCurrent()
            return lists.menu.value?.list
        }

        val list: SuggestionList? get() = lists.menu.value?.list

        /** From the top to the lowest. */
        val titles: List<String> get() = rows.map { it.title.text }
        val rows: List<Suggestion> get() = assertIs<SuggestionList.Rows>(list).rows
    }

    @Test
    fun `preloading waits for a running workspace and discards an older answer after a change`() =
        runTest {
            val phone = Phone(this)
            phone.state.value = LinkState.Asleep
            phone.lists.watchFiles()
            runCurrent()
            assertTrue(phone.asked.isEmpty())
            phone.state.value = LinkState.Open
            runCurrent()
            assertEquals(1, phone.asked.size)
            phone.lists.filesChanged()
            phone.answer(filesAnswer("old.md"))
            assertEquals(SuggestionList.Loading, phone.type("@"))
            phone.answer(filesAnswer("new.md"))
            assertEquals(listOf("new.md"), phone.titles)
            assertEquals(2, phone.asked.size)
        }

    private fun filesAnswer(vararg paths: String) = """{"files":[${paths.joinToString { "\"$it\"" }}]}"""

    /** The letters of a row that are drawn bold. */
    private val Lettered.bold: String get() = typed.joinToString("|") { text.substring(it) }

    @Test
    fun `opening a folder asks only its repository and excludes fuzzy matches from outside it`() =
        runTest {
            val phone = Phone(this, mapOf("ios" to "team/ios", "android" to "team/android"))
            phone.files =
                {
                    filesAnswer(
                        "screens/Home.kt",
                        "screens/chat/Chat.kt",
                        "other/screens/Home.kt",
                        "screenshots/test.png",
                    )
                }
            val folder = Pill.Folder("android/screens")
            assertEquals(
                PillContents.Folder(folder.path, listOf("Home.kt", "chat/Chat.kt"), false),
                phone.lists.read(folder),
            )
            assertEquals(
                """file.tree {"workspaceId":"$KEY","limit":1000,"includeIgnored":true,"query":"screens/","repository":"team/android"}""",
                phone.asked.single(),
            )
            assertEquals(PillContents.Missing, phone.lists.read(Pill.Folder("elsewhere/screens")))
            phone.state.value = LinkState.Asleep
            assertEquals(PillContents.Asleep, phone.lists.read(folder))
            assertEquals(1, phone.asked.size)
        }

    @Test
    fun `skills with the same id in two repositories are read by their full name`() =
        runTest {
            val phone = Phone(this)
            phone.lists.agent = "claude"
            phone.skills = """
                {"skills":[
                    {"id":"review","name":"ios:Review","path":null,"description":"","body":"iOS steps"},
                    {"id":"review","name":"android:Review","path":null,"description":"","body":"Android steps"}
                ]}
            """
            val skill = Pill.Skill("review", "android:Review", null)
            assertEquals(PillContents.Skill("Android steps"), phone.lists.read(skill))
            assertEquals(PillContents.Missing, phone.lists.read(skill.copy(label = "Review")))
        }

    @Test
    fun `nothing is asked before a list is open`() =
        runTest {
            val phone = Phone(this)
            phone.lists.agent = "claude"

            assertNull(phone.type("a plain sentence"))
            assertEquals(emptyList(), phone.asked)
        }

    @Test
    fun `an at sign asks the workspace for its files like the Mac does`() =
        runTest {
            val phone = Phone(this)
            assertEquals(SuggestionList.Loading, phone.type("change @run-"))

            assertEquals(
                listOf(
                    """file.tree {"workspaceId":"$KEY",""" +
                        """"limit":64,"includeIgnored":true,"query":"run-"}""",
                ),
                phone.asked,
            )
            phone.answer(
                filesAnswer(
                    "desktop/loading/run-stream.tsx",
                    "docs/run-order.md",
                    "docs/pictures/run-stream/one.png",
                ),
            )

            // The best one is the lowest.
            assertEquals(listOf("one.png", "run-stream.tsx", "run-stream/", "run-order.md"), phone.titles)
            assertEquals("docs/pictures", phone.rows[2].detail.text)
            assertEquals("run-", phone.rows[3].title.bold)
            // Here only the folder has the letters.
            assertEquals("" to "run-", phone.rows[0].title.bold to phone.rows[0].detail.bold)
        }

    @Test
    fun `while a request runs only the newest of the others waits`() =
        runTest {
            val phone = Phone(this)
            listOf("@r", "@ru", "@run", "@run-").forEach(phone::type)
            assertEquals(1, phone.asked.size)

            phone.answer(filesAnswer("run-stream.tsx", "rest.ts"))

            assertEquals(2, phone.asked.size)
            assertTrue("\"query\":\"run-\"" in phone.asked.last())
            // What is known already is shown until the answer comes.
            assertEquals(listOf("run-stream.tsx"), phone.titles)
            phone.answer(filesAnswer())
            assertEquals(SuggestionList.NothingFound, phone.list)
        }

    @Test
    fun `a list that was closed asks for nothing more`() =
        runTest {
            val phone = Phone(this)
            phone.type("@r")
            phone.type("@ru")
            phone.type("")
            phone.answer(filesAnswer("run.ts"))

            assertEquals(1, phone.asked.size)
            assertNull(phone.list)
        }

    @Test
    fun `an answer is good for two seconds`() =
        runTest {
            val phone = Phone(this)
            phone.files = { filesAnswer("run.ts") }
            phone.type("@run")
            phone.type("")
            phone.now += java.time.Duration.ofSeconds(1)
            phone.type("@run")
            assertEquals(1, phone.asked.size)

            phone.type("")
            phone.now += java.time.Duration.ofSeconds(1)
            phone.type("@run")
            assertEquals(2, phone.asked.size)
        }

    @Test
    fun `after a space that nothing matches the list closes, and deleting brings it back`() =
        runTest {
            val phone = Phone(this)
            phone.files =
                { filesAnswer(*if ("my notes" in it || "\"my\"" in it) arrayOf("my notes.md") else arrayOf()) }

            assertIs<SuggestionList.Rows>(phone.type("@my notes"))
            assertNull(phone.type("@my notes are"))
            assertNull(phone.type("@my notes are h"))
            assertIs<SuggestionList.Rows>(phone.type("@my notes"))

            // Without a space the list says that nothing fits.
            assertEquals(SuggestionList.NothingFound, phone.type("@runstrem"))
            assertNull(phone.type("@runstrem "))
            assertEquals(SuggestionList.NothingFound, phone.type("@runstrem"))
        }

    @Test
    fun `a list that a person closed stays closed for this word`() =
        runTest {
            val phone = Phone(this)
            phone.files = { filesAnswer("run.ts") }
            phone.type("@ru")
            phone.lists.close()

            assertNull(phone.list)
            assertNull(phone.type("@run"))
            assertNull(phone.type("@r"))
            assertNull(phone.type(""))
            assertIs<SuggestionList.Rows>(phone.type("@r"))
        }

    @Test
    fun `a selection has no list`() =
        runTest {
            val phone = Phone(this)
            phone.files = { filesAnswer("run.ts") }
            phone.type("@run")
            phone.lists.follow(EditedWords(Words("@run"), 0, 4))

            assertNull(phone.list)
        }

    @Test
    fun `a broken connection says so, and a person can try again`() =
        runTest {
            val phone = Phone(this)
            phone.type("@run")
            phone.breakOff()
            assertEquals(SuggestionList.Unreachable, phone.list)

            phone.lists.tryAgain()
            runCurrent()
            assertEquals(SuggestionList.Loading, phone.list)
            phone.answer("broken")
            assertEquals(SuggestionList.Unreachable, phone.list)

            phone.lists.tryAgain()
            runCurrent()
            advanceTimeBy(10_001)
            assertEquals(SuggestionList.Unreachable, phone.list)

            phone.files = { filesAnswer("run.ts") }
            phone.lists.tryAgain()
            runCurrent()
            assertEquals(listOf("run.ts"), phone.titles)
        }

    @Test
    fun `an answer stays when a later try fails`() =
        runTest {
            val phone = Phone(this)
            phone.files = { filesAnswer("run.ts") }
            phone.type("@run")
            phone.type("")
            phone.files = { "broken" }
            phone.now += java.time.Duration.ofSeconds(5)
            phone.type("@run")

            assertEquals(2, phone.asked.size)
            assertEquals(listOf("run.ts"), phone.titles)
        }

    @Test
    fun `a workspace that sleeps is not asked until it is awake`() =
        runTest {
            val phone = Phone(this)
            phone.state.value = LinkState.Asleep
            phone.lists.agent = "claude"
            runCurrent()

            assertEquals(SuggestionList.Asleep, phone.type("@run"))
            assertEquals(emptyList(), phone.asked)
            // The commands are known, and GitHub answers without the workspace.
            assertIs<SuggestionList.Rows>(phone.type("/"))
            assertEquals(SuggestionList.NothingFound, phone.type("#1"))

            phone.type("@run")
            phone.files = { filesAnswer("run.ts") }
            phone.state.value = LinkState.Open
            runCurrent()
            assertEquals(listOf("run.ts"), phone.titles)
        }

    @Test
    fun `inside a folder the lowest row takes all of it and the others go further in`() =
        runTest {
            val phone = Phone(this)
            phone.files = { filesAnswer("docs/run-order.md", "docs/menu-rules.md", "docs/pictures/one.png") }
            phone.type("compare it with @docs/")

            assertEquals(
                listOf("docs/pictures/one.png", "docs/menu-rules.md", "docs/run-order.md", "docs/pictures/", "docs/"),
                phone.titles,
            )
            assertEquals(
                listOf(Suggestion.Folder.Use.Open, Suggestion.Folder.Use.TakeWhole),
                phone.rows.takeLast(2).map { assertIs<Suggestion.Folder>(it).use },
            )
            assertTrue(phone.rows.all { it.title.typed.isEmpty() && it.detail.text.isEmpty() })

            val words = Words("compare it with @docs/")
            val typed = checkNotNull(phone.lists.menu.value).typed
            val further = words.pick(phone.rows[3], typed).edited
            assertEquals("compare it with @docs/pictures/", further.words.text)
            assertEquals(further.words.text.length, further.start)
            val whole = words.pick(phone.rows[4], typed).edited
            assertEquals(Pill.Folder("docs"), whole.words.pillAt(16))
            assertEquals("compare it with `docs/` ", whole.words.written)
        }

    @Test
    fun `several repositories are asked one by one and named by their folders`() =
        runTest {
            val phone = Phone(this, mapOf("zeros" to "withso/zeros", "site" to "withso/site"))
            phone.files = { filesAnswer(if ("withso/site" in it) "home.ts" else "deep/home.ts") }
            phone.type("@home")

            assertTrue(phone.asked.all { "\"repository\":\"withso/" in it })
            assertEquals(listOf("zeros/deep/home.ts", "site/home.ts"), phone.rows.map { (it as Suggestion.File).path })
            assertNull(phone.type("#15"))
        }

    @Test
    fun `what is known of the workspace later counts for the open list`() =
        runTest {
            val phone = Phone(this)
            val place = phone.lists.place
            phone.lists.place = place.copy(checkoutPath = null)
            phone.lists.agent = "claude"
            phone.skills = null
            phone.type("/zer")
            // The answer to what was asked before belongs to the old place.
            phone.lists.place = place
            val answer =
                """{"skills":[{"id":"zeros-ui","name":"zeros-ui","description":"","body":"x",
                   "path":"/home/user/zeros/.claude/skills/zeros-ui/SKILL.md"}]}"""
            phone.answer(answer)
            assertEquals(SuggestionList.Loading, phone.list)
            phone.answer(answer)
            val skill = phone.rows.single() as Suggestion.Command
            assertEquals(".claude/skills/zeros-ui/SKILL.md", skill.command.path)
            assertEquals(2, phone.asked.size)
            phone.lists.place = place.copy()
            assertEquals(2, phone.asked.size, "nothing is new")
        }

    @Test
    fun `a slash lists the commands at once and the skills when they come`() =
        runTest {
            val phone = Phone(this)
            phone.lists.agent = "claude"
            phone.skills = null
            phone.type("/")

            assertEquals(
                CommandTab.All,
                phone.lists.menu.value
                    ?.tab,
            )
            assertEquals("/clear", phone.titles.last())
            assertEquals(
                listOf(
                    """skills.list {"workspaceId":"$KEY","cwd":"$KEY","agentId":"claude"}""",
                ),
                phone.asked,
            )
            phone.answer(
                """{"skills":[
                    {"id":"zeros-ui","name":"zeros-ui","description":"Zeros design system","icon":null,"body":"x",
                     "path":"/home/user/zeros/.claude/skills/zeros-ui/SKILL.md","content":"x"},
                    {"id":"zeros-workspaces","name":"zeros-workspaces","description":"","body":"x",
                     "path":"/home/user/.claude/skills/zeros-workspaces/SKILL.md"}]}""",
            )
            phone.lists.show(CommandTab.Skills)
            assertEquals(listOf("zeros-workspaces", "zeros-ui", "visualize"), phone.titles)

            phone.type("/zer")
            assertEquals(
                CommandTab.Skills,
                phone.lists.menu.value
                    ?.tab,
            )
            assertEquals(listOf("zeros-workspaces", "zeros-ui"), phone.titles)
            assertEquals(
                "zer",
                phone.rows
                    .last()
                    .title.bold,
            )
            assertEquals(listOf("zeros-workspaces", "Zeros design system"), phone.rows.map { it.detail.text })

            val picked = Words("/zer").pick(phone.rows.last(), checkNotNull(phone.lists.menu.value).typed)
            assertNull(picked.act)
            assertEquals(
                Pill.Skill("zeros-ui", "zeros-ui", ".claude/skills/zeros-ui/SKILL.md"),
                picked.edited.words.pillAt(0),
            )
            // This one lies outside the repository.
            assertNull((phone.rows.first() as Suggestion.Command).command.path)

            phone.lists.show(CommandTab.Commands)
            assertEquals(SuggestionList.NothingFound, phone.list)
            // A new list starts on the first tab.
            phone.type("")
            phone.type("/")
            assertEquals(
                CommandTab.All,
                phone.lists.menu.value
                    ?.tab,
            )
        }

    @Test
    fun `without an agent there are no commands`() =
        runTest {
            val phone = Phone(this)

            assertEquals(SuggestionList.NothingFound, phone.type("/"))
            assertEquals(emptyList(), phone.asked)
        }

    @Test
    fun `some commands act at once and the others become a pill`() =
        runTest {
            val phone = Phone(this)
            phone.lists.agent = "claude"

            fun tap(words: String): Picked {
                phone.type(words)
                return Words(words).pick(phone.rows.last(), checkNotNull(phone.lists.menu.value).typed)
            }
            assertEquals(Picked(EditedWords(Words("then "), 5), CommandAct.Compact), tap("then /comp"))
            val review = tap("then /rev")
            assertNull(review.act)
            assertEquals("then /review ", review.edited.words.written)
            // Only the whole name puts the chat away at once.
            assertNull(tap("/cle").act)
            assertEquals(CommandAct.Clear, tap("/clear").act)
        }

    @Test
    fun `a broad search leaves all matching requests within reach`() =
        runTest {
            val phone = Phone(this)
            val items = (1..50).joinToString { """{"number":$it,"title":"Item $it","url":"https://example.com/$it"}""" }
            phone.pullRequests = """{"result":[$items]}"""
            phone.type("#item")
            assertEquals(50, phone.titles.size)
        }

    @Test
    fun `a hash finds pull requests by number and by title`() =
        runTest {
            val phone = Phone(this)
            phone.pullRequests = PULL_REQUESTS
            phone.type("do it as in #15")

            assertEquals(listOf("""{"op":"gh.prList","params":{"state":"all"}}"""), phone.asked)
            assertEquals(listOf("#1540", "#1571", "#1598"), phone.titles)
            assertEquals(
                "Loader for working rows",
                phone.rows
                    .last()
                    .detail.text,
            )
            assertEquals(
                "#15",
                phone.rows
                    .last()
                    .title.bold,
            )
            assertEquals(
                listOf(PullRequestState.Merged, PullRequestState.Closed, PullRequestState.Open),
                phone.rows.map { (it as Suggestion.PullRequest).state },
            )

            phone.type("do it as in #load")
            assertEquals(listOf("#1598"), phone.titles)
            assertEquals(
                "" to "Load",
                phone.rows
                    .single()
                    .title.bold to
                    phone.rows
                        .single()
                        .detail.bold,
            )
            val picked =
                Words(
                    "do it as in #load",
                ).pick(phone.rows.single(), checkNotNull(phone.lists.menu.value).typed)
            assertEquals("do it as in #1598 ", picked.edited.words.written)
            // Still fresh.
            assertEquals(1, phone.asked.size)

            assertEquals(SuggestionList.NothingFound, phone.type("#nobody"))
        }
}

/** As `gh.prList` answers, with the fields of `projection` in the server's `github-api.ts`. */
private val PULL_REQUESTS =
    """
    {"authority":{"connectionGeneration":"1","repositoryId":"1","repository":"withso/zeros","branch":"rows",
      "baseBranch":"main","contextRevision":"1"},
     "result":[
      {"number":1598,"url":"https://github.com/withso/zeros/pull/1598","state":"ready","title":"Loader for working rows",
       "body":"","authorLogin":"maya","baseBranch":"main","headBranch":"rows","mergedAt":null,"isMergeable":null},
      {"number":1571,"url":"https://github.com/withso/zeros/pull/1571","state":"closed","title":"Bottom bar on tablets"},
      {"number":1540,"url":"https://github.com/withso/zeros/pull/1540","state":"merged","title":"Icons in the menu"}]}
    """.trimIndent()
