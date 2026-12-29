package build.zeros.core.send

import build.zeros.core.composer.Draft
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Words
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SentNamesTest {
    @Test
    fun `after a restart only the selected names survive and only with the original message`() =
        runTest {
            val words =
                Words(
                    "  #42 \uE000 \uE001 \uE002 /review  ",
                    mapOf(
                        '\uE000' to Pill.File("docs/readme.md"),
                        '\uE001' to Pill.PullRequest(42, "Review", "https://github.com/a/b/pull/42"),
                        '\uE002' to Pill.Skill("review", "Review", null),
                    ),
                )
            val content = Draft(words).message(null)
            val queue = SendQueue(listOf(QueuedMessage("sent", content, OPTIONS, 1))).finished("sent")
            val saved = queue.changeFrom(SendQueue())
            val restored = SavedSendQueue(checkNotNull(saved.head), saved.messages).queue()
            val names = restored.sentNames.getValue("sent")
            assertEquals(listOf(14, 18), names.inText("#42 readme.md #42 /review /review").map { it.start })
            val plain = "#42 `docs/readme.md` #42 /review /review"
            assertEquals(listOf(4, 21, 25), names.inText(plain).map { it.start })
            assertTrue(names.inText("#21 readme.md #42 /review /review").isEmpty())
            assertTrue(
                SendQueue(listOf(QueuedMessage("sent", content, OPTIONS, 1))).without("sent").sentNames.isEmpty(),
            )
        }
}
