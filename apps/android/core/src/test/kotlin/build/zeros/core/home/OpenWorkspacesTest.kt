package build.zeros.core.home

import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame

/** When the page of a pull request is another one. What each part does is in the tests of that part. */
@OptIn(ExperimentalCoroutinesApi::class)
class OpenWorkspacesTest {
    private val mine = workspace("a").copy(readOnly = null, canExecute = null, canManage = null, repositories = null)

    private fun Workspace.with(number: Int?): Workspace =
        copy(github = WorkspacePullRequest(headSha = null, number = number, state = "ready", url = null))

    private fun test(test: suspend TestScope.(HomePhone) -> Unit) =
        runTest {
            val phone = HomePhone(this)
            phone.workspaces += mine.with(412)
            phone.start()
            test(phone)
        }

    private suspend fun TestScope.change(
        phone: HomePhone,
        change: (Workspace) -> Workspace,
    ) {
        phone.workspaces[0] = change(phone.workspaces[0])
        phone.home.refresh()
        runCurrent()
    }

    @Test
    fun `news of the workspace keep the page, another pull request brings another one`() =
        test { phone ->
            val opened = checkNotNull(phone.home.workspaces.open(phone.workspaces[0]))
            val first = checkNotNull(opened.pullRequest.value)
            change(phone) { it.copy(title = "New name").with(412) }
            assertSame(first, opened.pullRequest.value)

            change(phone) { it.with(413) }
            val second = checkNotNull(opened.pullRequest.value)
            assertNotSame(first, second)
            assertEquals(
                413,
                second.state.value.pull
                    ?.number,
            )
        }

    @Test
    fun aCheckoutReplacesOnlyItsOwnReviewEvenWhenTheNumberStays() =
        test { phone ->
            val workspace = phone.workspaces.first()
            val review = checkNotNull(workspace.github)
            val first = WorkspaceRepository(workspace.repository, review)
            val second = WorkspaceRepository("other/repo", review.copy(branch = "previous", baseBranch = "main"))
            change(phone) { it.copy(repositories = listOf(first, second)) }
            val pages = checkNotNull(phone.home.workspaces.open(phone.workspaces.first())).pullRequests
            val before = pages.value
            val switched = second.copy(github = review.copy(branch = "next", baseBranch = "release"))
            change(phone) { it.copy(repositories = listOf(first, switched)) }
            val next = pages.value.getValue(second.repository)
            assertSame(
                before.getValue(first.repository.lowercase()),
                pages.value.getValue(first.repository.lowercase()),
            )
            assertNotSame(before.getValue(second.repository), next)
            assertEquals(
                "next",
                next.state.value.pull
                    ?.branch,
            )
            assertEquals(
                "release",
                next.state.value.pull
                    ?.base,
            )
        }

    @Test
    fun `who may only look gets a page without merge, and the other way round`() =
        test { phone ->
            val opened = checkNotNull(phone.home.workspaces.open(phone.workspaces[0]))
            assertEquals(
                false,
                opened.pullRequest.value
                    ?.state
                    ?.value
                    ?.isViewOnly,
            )
            change(phone) { it.copy(creatorUserId = "maya", readOnly = true, canExecute = false, canManage = false) }
            assertEquals(
                true,
                opened.pullRequest.value
                    ?.state
                    ?.value
                    ?.isViewOnly,
            )
            change(phone) { mine.with(412) }
            assertEquals(
                false,
                opened.pullRequest.value
                    ?.state
                    ?.value
                    ?.isViewOnly,
            )
        }

    @Test
    fun `a workspace that this version can't open has nothing around it`() =
        test { phone ->
            val unknown = mine.copy(id = id("b"), placement = ServerValue.Unknown("moon"))
            assertNull(phone.home.workspaces.open(unknown))
        }
}
