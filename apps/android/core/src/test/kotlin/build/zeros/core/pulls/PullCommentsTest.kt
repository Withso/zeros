package build.zeros.core.pulls

import build.zeros.core.WireJson
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.document
import build.zeros.core.composer.fileName
import build.zeros.core.markdown.Block
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class PullCommentsTest {
    private val github = FakeGithub()
    private val PullRequestPage.comments get() = state.value.pull?.comments
    private val url = "https://github.com/withso/zeros/pull/412#discussion_r1"

    private fun thread(body: String = "first") =
        """
        {"headSha":"${FakeGithub.HEAD}","baseSha":"${FakeGithub.BASE}","threadsTruncated":true,"threads":[
          {"id":"t1","path":"ios/Some File.swift","side":"LEFT","startLine":null,"line":42,"originalStartLine":39,
           "isResolved":false,"isOutdated":false,"commentsTruncated":true,"comments":[
             {"author":{"login":"check","kind":"bot"},"body":${JsonPrimitive(body)},"url":"$url","createdAt":2},
             {"author":{"login":"Deleted account","kind":"human"},"body":"yes\n\nno\n","url":null,"createdAt":3}
           ]}
        ]}
        """.trimIndent()

    private fun entry(
        kind: String,
        at: Int,
        body: String,
    ) = FakeGithub
        .review(
            "name[bot]",
            "commented",
            at,
            kind,
        ).replace("\"body\":\"\"", "\"body\":${JsonPrimitive(body)}")

    @Test
    fun timelineAndLinesInReadingOrderWithNoEmptyReviews() =
        runTest {
            val first = entry("review", 1, "Review text")
            val later = entry("comment", 4, "Note")
            val hidden = entry("comment", 5, "<!-- hidden -->")
            github.reviews = "[$first,$later,$hidden,${entry("review", 6, " ")}]"
            github.inline = thread()
            val page = github.page(backgroundScope)
            page.refresh()
            val all = checkNotNull(page.comments)
            assertEquals(listOf("review:1", "github:t1", "comment:4"), all.items.map { it.id })
            assertTrue(all.threadsTruncated)
            assertTrue(all.items[1].commentsTruncated)
            val review = all.items.first().tile()
            assertEquals("name", review.author)
            assertEquals("pr412-comment-name.md", review.fileName)
            assertEquals("# GitHub PR withso/zeros#412 review by name (bot)\n\n\nReview text\n", review.document)
            assertTrue(
                all.items
                    .last()
                    .tile()
                    .document
                    .startsWith("# GitHub PR withso/zeros#412 conversation comment"),
            )
        }

    @Test
    fun theSavedTileKeepsTheWholeMarkdownDocumentAndItsSource() =
        runTest {
            val long = "<!-- hidden -->\n**Change** this\n\n```suggestion\n" + "a".repeat(59_000) + "\n```"
            github.inline = thread(long)
            val page = github.page(backgroundScope)
            page.refresh()
            val comment = checkNotNull(page.comments).items.single()
            val draft = Draft(tiles = listOf(Tile("one", comment.tile())))
            val restored = WireJson.decodeFromString<Draft>(WireJson.encodeToString(draft))
            val tile = restored.tiles.single().content as TileContent.Comment
            val snapshot = comment.attached(tile)
            assertEquals(long.removePrefix("<!-- hidden -->"), snapshot.first.body)
            assertEquals("yes\n\nno\n", snapshot.replies.single().body)
            assertSame(tile, snapshot.tile())
            assertEquals("Change this", tile.text)
            assertEquals("pr412-Some-File.swift-L42.md", tile.fileName)
            assertEquals(
                "# GitHub PR withso/zeros#412 thread comment by check (bot)\n\n" +
                    "File: `ios/Some File.swift:39–42` (removed side)\nStatus: unresolved\nLink: $url\n\n" +
                    "\n${long.substringAfter('\n')}\n\n## Replies\n\n**Deleted account**:\n> yes\n>\n> no\n>\n",
                tile.document,
            )
        }

    @Test
    fun slowAndMissingInlineReadsLeaveChecksAndTimelineAlone() =
        runTest {
            github.checks = FakeGithub.checks(FakeGithub.check("tests"))
            github.reviews = "[${entry("comment", 1, "note")}]"
            val wait = CompletableDeferred<Unit>()
            github.holds["gh.prInlineReview"] = wait
            github.inline = thread()
            val page = github.page(backgroundScope)
            val first = launch { page.refresh() }
            runCurrent()
            assertEquals(
                "note",
                page.comments
                    ?.items
                    ?.single()
                    ?.first
                    ?.body,
            )
            assertEquals(
                true,
                page.state.value.pull
                    ?.checks
                    ?.areAllPassed,
            )
            wait.complete(Unit)
            first.join()
            assertEquals(2, page.comments?.items?.size)
            github.refuse("gh.prInlineReview", 422)
            page.refresh()
            assertEquals(2, page.comments?.items?.size)
            assertTrue(page.state.value.isMissed)
            github.pull = FakeGithub.pull(""""headSha":"${FakeGithub.NEW_HEAD}"""")
            page.refresh()
            assertEquals(
                "note",
                page.comments
                    ?.items
                    ?.single()
                    ?.first
                    ?.body,
            )
            github.refuse("gh.prGet", 409, "workspace_read_only")
            page.refresh()
            assertNull(page.comments)
        }

    @Test
    fun aFailedOptionalReadDoesNotMasqueradeAsAnEmptyList() =
        runTest {
            github.refuse("gh.prInlineReview", 503)
            val page = github.page(backgroundScope)
            page.refresh()
            assertNull(page.state.value.failure)
            assertFalse(page.comments?.inlineKnown == true)
            page.refresh()
            assertEquals(true, page.comments?.inlineKnown)
            assertTrue(checkNotNull(page.comments).items.isEmpty())
        }

    @Test
    fun tiesKeepTheTimelineFirstAndAnUnchangedRoundKeepsTheRows() =
        runTest {
            github.reviews = "[${entry("comment", 2, "first in timeline")},${entry("future", 3, "not a known kind")}]"
            github.inline = thread()
            val page = github.page(backgroundScope)
            page.refresh()
            val before = checkNotNull(page.comments)
            assertEquals(listOf("comment:2", "github:t1"), before.items.map { it.id })
            page.refresh()
            assertSame(before, page.comments)
        }

    @Test
    fun picturesAndSuggestionsAreReadableWithoutFetchingAnything() =
        runTest {
            val body =
                "<!-- hidden -->\nUse `x`\n\n![One](https://example.org/a.png)\n\n" +
                    "<img alt=\"Two\" src=\"https://example.org/b.png\">\n\n```suggestion\nlet x = 1\n```"
            github.inline = thread(body)
            val page = github.page(backgroundScope)
            page.refresh()
            val row = checkNotNull(page.comments).items.single()
            val text = row.preview.joinToString("") { it.text }
            assertTrue(listOf("One", "Two", "Use x", "let x = 1").all { it in text })
            assertFalse("hidden" in text || "https" in text)
            assertTrue(row.preview.any { it.text == "x" && it.isCode })
            assertTrue(row.first.blocks().none { it is Block.Picture })
            assertTrue(body.substringAfter('\n') in row.tile().document)
            assertFalse("hidden" in row.tile().document)
        }

    @Test
    fun codeKeepsHtmlAndHiddenMarkersLiterally() {
        val literal = "<!-- keep -->\n<img src=\"example.png\">"
        for (fence in listOf("```suggestion", "~~~html", "```")) {
            val message = CommentMessage("name", "$fence\n$literal\n${fence.take(3)}")
            assertEquals(literal, (message.blocks().single() as Block.Code).text)
        }
    }

    @Test
    fun hiddenCommentsStayOutOfTheDocumentExceptInCode() =
        runTest {
            val body = "Start<!-- private -->end\n\n`<!-- literal -->`\n\n~~~html\n<!-- sample -->\n~~~"
            github.inline = thread(body).replace("yes", "yes<!-- secret -->")
            val page = github.page(backgroundScope)
            page.refresh()
            val sent =
                checkNotNull(page.comments)
                    .items
                    .single()
                    .tile()
                    .document
            assertFalse("private" in sent || "secret" in sent)
            assertTrue("<!-- literal -->" in sent && "<!-- sample -->" in sent)
        }

    @Test
    fun aReadOnlyRefusalOnTheInlineRequestDropsCommentsQuietly() =
        runTest {
            github.inline = thread()
            val page = github.page(backgroundScope)
            page.refresh()
            assertTrue(page.comments?.items?.isNotEmpty() == true)
            github.refuse("gh.prInlineReview", 409, "workspace_read_only")
            page.refresh()
            assertNull(page.comments)
            assertNull(page.state.value.failure)
            assertTrue(page.state.value.isViewOnly)
        }

    @Test
    fun losingTheConnectionRemovesLoadedComments() =
        runTest {
            github.inline = thread()
            val page = github.page(backgroundScope)
            for (read in listOf("gh.prGet", "gh.prInlineReview", "gh.prReviews")) {
                page.refresh()
                assertTrue(page.comments?.items?.isNotEmpty() == true)
                github.refuse(read, 409, "github_connection_required")
                page.refresh()
                assertNull(page.comments)
            }
        }

    @Test
    fun oneLongLinkCannotMultiplyIntoMillionsOfCharacters() {
        val text = "[a][b] ".repeat(500) + "\n\n[b]: https://example.org/" + "x".repeat(55_000)
        val paragraphs = CommentMessage("name", text).blocks().filterIsInstance<Block.Paragraph>()
        assertTrue(paragraphs.flatMap { it.words }.none { it.target != null })
        assertTrue(
            paragraphs
                .first()
                .words
                .first()
                .text
                .startsWith("[a][b]"),
        )
    }
}
