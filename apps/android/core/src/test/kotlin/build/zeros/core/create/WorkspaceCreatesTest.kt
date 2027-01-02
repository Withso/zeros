package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.exception
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.changes.checkout
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.FakeHistory
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.SavedDrafts
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.home.HomePhone
import build.zeros.core.home.HomePhone.Companion.ORGANIZATION
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.send.SavedSendQueue
import build.zeros.core.send.SendPhone
import build.zeros.core.send.SendProblem
import build.zeros.core.send.queue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceCreatesTest {
    private val project =
        CreateProject(ORGANIZATION, "App", listOf(CreateRepository("example/project", "main")), id = "one")
    private val choice = AgentChoice("codex", "gpt-6.1-sol", "high", AgentChoice.FULL)

    private fun field(words: String) = Draft(Words(words), choice = choice)

    private inner class Phone(
        val test: TestScope,
    ) : SavedCreates,
        SavedDrafts {
        val home = HomePhone(test)
        var scope = test.backgroundScope + Job(test.backgroundScope.coroutineContext[Job])
        val posts = mutableListOf<HttpRequest>()
        var machine =
            workspace(
                "a",
            ).copy(
                readOnly = false,
                canExecute = true,
                project = null,
                state = ServerValue.Known(WorkspaceState.Creating),
            )
        var refuse: String? = null
        var details = ""
        var extra = ""
        var available = true
        val targets = mutableListOf<JsonObject>()
        var refuseTarget = false
        val computer =
            WorkspaceComputer { operation, fields ->
                assertEquals("git.changeTarget", operation)
                targets += fields
                assertTrue(handed.isEmpty())
                if (refuseTarget) throw CloudFailure(CloudFailure.Reason.Refused)
                JsonObject(mapOf("baseBranch" to fields.getValue("newTarget")))
            }
        var gate: CompletableDeferred<Unit>? = null
        var hidden = false
        var hiddenOptions = false
        var stopCalls = 0
        var receipt: String? = null
        var detail: String? = null
        var recoveries = 0
        var lose = false
        var full = false
        var rejectTransfer = false
        var committing: CompletableDeferred<Unit>? = null
        val rows = mutableMapOf<String, SavedCreation>()
        val handed = mutableListOf<CreateDelivery>()
        val client =
            CloudClient("https://api.example.com") { request ->
                if (request.method == "POST" && request.url.endsWith("workspaces")) {
                    assertTrue(rows.containsKey(ORGANIZATION))
                    posts += request
                    gate?.await()
                    if (lose) throw IOException()
                    refuse?.let {
                        val status =
                            when (it) {
                                "repository_branch_not_found", "not_found" -> 404

                                "github_cloud_access_denied", "pro_required", "organization_member_on_hold",
                                "github_repository_unavailable", "github_sso_required",
                                -> 403

                                else -> 409
                            }
                        val body =
                            when (it) {
                                "github_cloud_access_denied" -> {
                                    """{"error":{"code":"github_cloud_access_denied",
                                    "message":"Original access was revoked"}}"""
                                }

                                "repository_branch_not_found" -> {
                                    """{"error":{"code":"repository_branch_not_found",
                                    "message":"Branch release does not exist in owner/web."$details}}"""
                                }

                                else -> {
                                    """{"error":{"code":"$it","message":"Unavailable"}}"""
                                }
                            }
                        throw HttpResponse(status, emptyMap(), body.encodeToByteArray()).exception(Instant.EPOCH)
                    }
                }
                if (request.url.endsWith("/recover")) {
                    recoveries++
                    machine = machine.copy(state = ServerValue.Known(WorkspaceState.Starting))
                }
                if (request.url.endsWith("/stop")) {
                    stopCalls++
                    machine =
                        machine.copy(
                            state = ServerValue.Known(WorkspaceState.Failed),
                            errorCode = "cloud_create_stopped",
                        )
                }
                if ((hidden || (hiddenOptions && request.url.endsWith("/agent-options"))) && request.method == "GET") {
                    throw HttpResponse(404, emptyMap(), """{"error":{"code":"not_found"}}""".encodeToByteArray())
                        .exception(Instant.EPOCH)
                }
                val code = if (request.method == "POST") 201 else 200
                val body =
                    if (request.url.endsWith("/agent-options")) {
                        """{"workspaceId":"${machine.id}","agents":[{"id":"codex","name":"Codex","available":$available,
                        "models":[{"id":"gpt-6.1-sol","label":"GPT","effortLevels":["low","high"]}]}],
                        "permissionModes":[{"id":"bypass","label":"Full access"}],"defaultPermissionMode":"bypass"}"""
                    } else {
                        val document = WireJson.encodeToString(WorkspaceResponse(machine))
                        if (code == 201) (receipt ?: document).dropLast(1) + extra + "}" else detail ?: document
                    }
                HttpResponse(code, emptyMap(), body.encodeToByteArray())
            }

        override suspend fun creations(account: AccountKey) = rows.toMap()

        override suspend fun saveCreation(
            account: AccountKey,
            organizationId: String,
            previous: String?,
            next: SavedCreation,
            delivery: CreateDelivery?,
        ): Boolean {
            if (delivery != null && rejectTransfer) return false
            if (delivery != null) committing?.await()
            if (full || rows[organizationId]?.revision != previous) return false
            rows[organizationId] = next
            if (delivery != null) handed += delivery
            return true
        }

        lateinit var drafts: Drafts

        override suspend fun drafts(account: AccountKey): Map<ChatAddress, String> =
            handed
                .mapNotNull { delivery ->
                    delivery.change.submitted
                        ?.rest
                        ?.let { delivery.chat to it }
                }.toMap()

        override suspend fun saveDrafts(
            account: AccountKey,
            changes: Map<ChatAddress, String?>,
        ): Boolean = error("Only the transfer can write the new chat")

        override suspend fun eraseWorkspace(
            account: AccountKey,
            placement: Placement,
            workspaceId: String,
        ) = Unit

        fun open(org: String = ORGANIZATION): WorkspaceCreates {
            drafts = Drafts(home.account, this, scope, StandardTestDispatcher(test.testScheduler))
            return WorkspaceCreates(
                home.account,
                org,
                client,
                this,
                home.hasNetwork,
                scope,
                home.clock,
                drafts,
                { computer },
            ) { }.also { test.runCurrent() }
        }

        fun restart(): WorkspaceCreates {
            scope.cancel()
            scope = test.backgroundScope + Job(test.backgroundScope.coroutineContext[Job])
            return open()
        }

        suspend fun begin(
            creates: WorkspaceCreates,
            words: String = "first",
            hold: Boolean = false,
        ): String {
            creates.edit { it.choose(project).copy(field = field(words)) }
            val draft = assertNotNull(creates.state.value).draft
            val id = assertNotNull(creates.submit(draft, hold))
            assertNull(creates.submit(draft, hold))
            test.runCurrent()
            return id
        }

        fun document(
            state: String,
            fields: String = "",
        ): String =
            """{"workspace":{"id":"${machine.id}","version":2,"organizationId":"$ORGANIZATION",
            "creatorUserId":"me","placement":"cloud","repository":"example/project","name":"App",
            "branch":"work","baseBranch":"topic","state":"$state","number":1,"title":null,
            "activeAt":null,"archivedAt":null,"createdAt":"2026-01-02T00:00:00.000Z",
            "updatedAt":"2026-01-02T00:01:00.000Z","capabilities":{"agents":["codex","claude","cursor"],
            "terminal":true,"files":true,"git":true,"promptOutbox":1}$fields}}"""

        fun ready() {
            machine = machine.copy(state = ServerValue.Known(WorkspaceState.Running))
            test.advanceTimeBy(15_000)
            test.runCurrent()
        }
    }

    @Test fun `an unanswered post survives death and every message enters one queue in order`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val first = phone.open()
            val id = phone.begin(first)
            first.editPending(id) { field("second").copy(choice = choice.copy(effort = "low")) }
            first.send(
                id,
                first.state.value!!
                    .pending
                    .getValue(id)
                    .field,
            )
            first.editPending(id) { field("still typing") }
            phone.scope.cancel()
            assertEquals(
                listOf("first", "second", "still typing"),
                phone
                    .retainedDrafts(phone.home.account)!!
                    .filterNot {
                        it.isEmpty
                    }.map { it.words.text },
            )
            phone.lose = false
            val next = phone.restart()
            phone.ready()
            assertEquals(
                1,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(
                1,
                phone.posts
                    .map { it.body!!.decodeToString() }
                    .distinct()
                    .size,
            )
            val sent = phone.handed.single().change
            val queue = SavedSendQueue(sent.head!!, sent.messages).queue()
            assertEquals(listOf("first", "second"), queue.messages.map { it.content.text })
            assertEquals(listOf("high", "low"), queue.messages.map { it.options.effort })
            assertEquals("still typing", WireJson.decodeFromString<Draft>(sent.submitted!!.rest!!).words.text)
            assertTrue(
                next.state.value!!
                    .pending
                    .isEmpty(),
            )
            phone.restart()
            assertEquals(1, phone.handed.size)
            val sender = SendPhone(this)
            sender.close()
            sender.saved.save(phone.home.account, FakeHistory.CHAT, sent)
            sender.start()
            sender.wait(10.seconds)
            assertEquals(listOf("first"), sender.server.texts)
            sender.server.end("first")
            sender.wait(60.seconds)
            sender.start()
            sender.wait(10.seconds)
            assertEquals(listOf("first", "second"), sender.server.texts)
            sender.close()
        }

    @Test fun `offline stop and retry preserve separate drafts and held sends have no queue`() =
        runTest {
            val phone = Phone(this)
            phone.home.hasNetwork.value = false
            val creates = phone.open()
            val id = phone.begin(creates, hold = true)
            assertEquals(
                CreateStage.Waiting,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            creates.stop(id)
            phone.home.hasNetwork.value = true
            runCurrent()
            assertTrue(phone.posts.isEmpty())
            creates.retry(id)
            runCurrent()
            phone.ready()
            val change = phone.handed.single().change
            assertTrue(change.messages.isEmpty())
            assertEquals("first", WireJson.decodeFromString<Draft>(change.submitted!!.rest!!).words.text)
        }

    @Test fun `capacity waits beyond ninety seconds and an archive defeats handoff`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.home.now = phone.home.now.plusSeconds(1800)
            advanceTimeBy(120_000)
            assertEquals(
                CreateStage.Longer,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            phone.machine = phone.machine.copy(archivedAt = "later")
            phone.ready()
            assertTrue(phone.handed.isEmpty())
            assertEquals(
                CreateProblem.Archived,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .problem,
            )
        }

    @Test fun `a refusal restores only the untouched draft and preserves the key on retry`() =
        runTest {
            val phone = Phone(this)
            phone.refuse = "repository_branch_not_found"
            val creates = phone.open()
            phone.begin(creates)
            val restored = creates.state.value!!
            assertEquals("first", restored.draft.field.words.text)
            assertEquals(CreateProblem.BranchGone, restored.problem)
            assertTrue(restored.pending.isEmpty())
            phone.refuse = null
            assertNotNull(creates.submit(restored.draft))
            runCurrent()
            assertEquals(
                1,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(2, phone.posts.size)
        }

    @Test fun `a refused first request returns the words with its reason and keeps the key`() =
        runTest {
            val reasons =
                mapOf(
                    "pro_required" to CreateProblem.Pro,
                    "organization_member_on_hold" to CreateProblem.Hold,
                    "github_repository_unavailable" to CreateProblem.NoAccess,
                    "github_sso_required" to CreateProblem.Sso,
                    "github_authorization_expired" to CreateProblem.GitHubExpired,
                    "not_found" to CreateProblem.ChooseProject,
                    "cloud_source_review_required" to CreateProblem.Failed,
                )
            for ((code, problem) in reasons) {
                val phone = Phone(this)
                phone.refuse = code
                val creates = phone.open()
                phone.begin(creates)
                advanceTimeBy(120_000)
                val refused = phone.restart()
                advanceTimeBy(120_000)
                val state = refused.state.value!!
                assertEquals("first", state.draft.field.words.text, code)
                assertEquals(problem, state.problem, code)
                assertTrue(state.pending.isEmpty(), code)
                assertEquals(1, phone.posts.size, code)
                phone.refuse = null
                assertNotNull(refused.submit(state.draft), code)
                runCurrent()
                assertEquals(2, phone.posts.size, code)
                assertEquals(1, phone.posts.distinctBy { it.headers["Idempotency-Key"] }.size, code)
                phone.scope.cancel()
            }
        }

    @Test fun `a refused first request on screen waits there with its reason`() =
        runTest {
            val phone = Phone(this)
            phone.refuse = "pro_required"
            val creates = phone.open()
            creates.edit { it.choose(project).copy(field = field("first")) }
            val id = assertNotNull(creates.submit(creates.state.value!!.draft, visible = true))
            runCurrent()
            val pending =
                creates.state.value!!
                    .pending
                    .getValue(id)
            assertEquals(CreateStage.Failed, pending.stage)
            assertEquals(CreateProblem.Pro, pending.problem)
            assertTrue(pending.canMoveToDraft)
            assertTrue(creates.recoverDraft(id, explicit = false))
            assertEquals(CreateProblem.Pro, creates.state.value!!.problem)
        }

    @Test fun `a create that nobody answered is asked again until the server answers`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            advanceTimeBy(60_000)
            assertEquals(
                CreateStage.Unknown,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            val next = phone.restart()
            advanceTimeBy(60_000)
            phone.lose = false
            advanceTimeBy(16_000)
            phone.ready()
            assertTrue(
                next.state.value!!
                    .pending
                    .isEmpty(),
            )
            assertEquals(1, phone.handed.size)
            assertEquals(1, phone.posts.distinctBy { it.headers["Idempotency-Key"] }.size)
        }

    @Test fun `a second create and new writing stay separate when both fail`() =
        runTest {
            val phone = Phone(this)
            phone.home.hasNetwork.value = false
            val creates = phone.open()
            val one = phone.begin(creates)
            val two = phone.begin(creates, "second")
            creates.editPending(one) { field("follow up") }
            creates.edit { it.copy(field = field("third")) }
            phone.refuse = "github_repository_unavailable"
            phone.home.hasNetwork.value = true
            runCurrent()
            val state = phone.restart().state.value!!
            assertEquals("third", state.draft.field.words.text)
            assertEquals(
                "follow up",
                state.pending
                    .getValue(one)
                    .field.words.text,
            )
            assertEquals(
                "second",
                state.pending
                    .getValue(two)
                    .messages
                    .single()
                    .field.words.text,
            )
            assertEquals(CreateProblem.NoAccess, state.pending.getValue(one).problem)
            assertEquals(
                2,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
        }

    @Test fun `storage must commit before posting and before the handoff can retire the create`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val tile = Tile("file", TileContent.File("a", "text/plain", 4, "here"))
            creates.edit { it.choose(project).copy(field = field("words").copy(tiles = listOf(tile))) }
            val draft = creates.state.value!!.draft
            phone.full = true
            assertNull(creates.submit(draft))
            runCurrent()
            assertTrue(phone.posts.isEmpty())
            phone.full = false
            val id = assertNotNull(creates.submit(draft))
            runCurrent()
            phone.full = true
            phone.ready()
            assertTrue(phone.handed.isEmpty())
            assertTrue(id in creates.state.value!!.pending)
            phone.full = false
            phone.restart()
            val change = phone.handed.single().change
            assertTrue(
                SavedSendQueue(change.head!!, change.messages)
                    .queue()
                    .messages
                    .single()
                    .content.waitsForFiles,
            )
            assertEquals(1, phone.posts.size)
        }

    @Test fun `organization switch never submits another draft and unreadable files prevent cleanup`() =
        runTest {
            val phone = Phone(this)
            val one = phone.open()
            one.edit { it.choose(project).copy(field = field("here")) }
            val two = phone.open("other")
            assertNull(two.submit(one.state.value!!.draft))
            two.edit { it.copy(field = field("there")) }
            assertEquals(
                "here",
                phone
                    .restart()
                    .state.value!!
                    .draft.field.words.text,
            )
            assertEquals(
                "there",
                phone
                    .open("other")
                    .state.value!!
                    .draft.field.words.text,
            )
            phone.rows["other"] = SavedCreation("revision", "broken")
            assertNull(phone.retainedDrafts(phone.home.account))
        }

    @Test
    fun `the last eight projects and each branch survive an offline restart`() =
        runTest {
            val phone = Phone(this)
            phone.home.hasNetwork.value = false
            val creates = phone.open()
            repeat(9) { index ->
                creates.edit { it.choose(project.copy(id = "p$index")).copy(field = field("words")) }
                assertNotNull(creates.submit(creates.state.value!!.draft))
            }
            val several = project.copy(repositories = project.repositories + CreateRepository("owner/web", "next"))
            creates.edit {
                it
                    .choose(several)
                    .start("example/project", CreateStart("feature"))
                    .start("owner/web", CreateStart("release"))
                    .copy(field = field("keep"))
            }
            val restored = phone.restart().state.value!!
            assertEquals((8 downTo 1).map { "p$it" }, restored.recent)
            assertEquals(9, restored.pending.size)
            assertEquals(several, restored.draft.project)
            assertEquals(field("keep"), restored.draft.field)
            assertEquals("feature", restored.draft.starts["example/project"]?.branch)
            assertEquals("release", restored.draft.starts["owner/web"]?.branch)
        }

    @Test
    fun `pull target and model stay selected after send`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            creates.edit {
                it
                    .choose(project)
                    .start("example/project", CreateStart("topic", 5, "main"))
                    .copy(mergeInto = "next", field = field("words"))
            }
            assertNotNull(creates.submit(creates.state.value!!.draft))
            runCurrent()
            val draft =
                phone
                    .restart()
                    .state.value!!
                    .draft
            assertTrue(draft.field.isEmpty)
            assertEquals(choice, draft.field.choice)
            assertEquals(5, draft.starts["example/project"]?.number)
            assertEquals("next", draft.mergeInto)
            val body =
                WireJson.decodeFromString<CreateRequest>(
                    phone.posts
                        .single()
                        .body!!
                        .decodeToString(),
                )
            assertEquals("topic", body.sourceBranch)
            assertEquals("next", body.baseBranch)
        }

    @Test
    fun `stop during dispatch holds the message and a late receipt identifies the same workspace`() =
        runTest {
            val phone = Phone(this)
            val gate = CompletableDeferred<Unit>()
            phone.gate = gate
            val creates = phone.open()
            val id = phone.begin(creates)
            creates.stop(id)
            gate.complete(Unit)
            phone.ready()
            val stopped =
                creates.state.value!!
                    .pending
                    .getValue(id)
            assertEquals(CreateStage.Stopped, stopped.stage)
            assertEquals(phone.machine.id, stopped.workspaceId)
            assertTrue(phone.handed.isEmpty())
            val next = phone.restart()
            assertTrue(next.retry(id))
            runCurrent()
            assertEquals(1, phone.posts.size)
            assertTrue(phone.handed.isEmpty())
            assertEquals(
                "first",
                next.state.value!!
                    .pending
                    .getValue(id)
                    .messages
                    .single()
                    .field.words.text,
            )
        }

    @Test
    fun `a recoverable failure uses recover and deletion never creates a replacement`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.machine =
                phone.machine.copy(
                    state = ServerValue.Known(WorkspaceState.Failed),
                    recoverable = true,
                    errorCode = "worker_boot_timeout",
                )
            advanceTimeBy(6_000)
            assertEquals(
                CreateStage.Failed,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            assertTrue(creates.retry(id))
            runCurrent()
            assertEquals(1, phone.recoveries)
            phone.detail = phone.document("deleting")
            phone.ready()
            assertEquals(
                CreateProblem.Deleted,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .problem,
            )
            assertTrue(!creates.retry(id))
            assertEquals(1, phone.posts.size)
            assertTrue(phone.handed.isEmpty())
        }

    @Test
    fun `a permanent refusal after creation restores the original and never overwrites later words`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            phone.begin(creates)
            phone.machine =
                phone.machine.copy(
                    state = ServerValue.Known(WorkspaceState.Failed),
                    errorCode = "repository_branch_not_found",
                    recoverable = false,
                )
            advanceTimeBy(6_000)
            val restored = creates.state.value!!
            assertEquals(CreateProblem.BranchGone, restored.problem)
            assertEquals("first", restored.draft.field.words.text)
            assertTrue(restored.pending.isEmpty())
            assertTrue(phone.handed.isEmpty())
            phone.machine =
                workspace(
                    "b",
                ).copy(
                    readOnly = false,
                    canExecute = true,
                    project = null,
                    state = ServerValue.Known(WorkspaceState.Creating),
                )
            val id = assertNotNull(creates.submit(restored.draft))
            runCurrent()
            assertEquals(
                2,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(
                phone.machine.id,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .workspaceId,
            )
        }

    @Test
    fun `check again cannot replace an unknown workspace even after a later denial`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            advanceTimeBy(20_000)
            assertEquals(
                CreateStage.Unknown,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            phone.lose = false
            phone.refuse = "github_authorization_expired"
            creates.retry(id)
            advanceTimeBy(20_000)
            assertEquals(
                CreateStage.Unknown,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            phone.refuse = null
            creates.retry(id)
            phone.ready()
            assertEquals(
                1,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(1, phone.handed.size)
        }

    @Test fun `a differing target is set without rebasing before the first prompt`() =
        runTest {
            val phone = Phone(this)
            phone.refuseTarget = true
            val creates = phone.open()
            creates.edit {
                it
                    .choose(project)
                    .start("example/project", CreateStart("topic"))
                    .copy(mergeInto = "next", field = field("words"))
            }
            val id = assertNotNull(creates.submit(creates.state.value!!.draft))
            phone.ready()
            val body =
                WireJson.decodeFromString<CreateRequest>(
                    phone.posts
                        .single()
                        .body!!
                        .decodeToString(),
                )
            assertNull(body.sourceBranch)
            assertEquals("topic", body.baseBranch)
            val change = phone.targets.single()
            assertEquals(JsonPrimitive("next"), change["newTarget"])
            assertEquals(JsonPrimitive(false), change["rebase"])
            assertTrue(phone.handed.isEmpty())
            phone.refuseTarget = false
            assertTrue(creates.retry(id))
            runCurrent()
            assertEquals(1, phone.handed.size)
            assertEquals(1, phone.posts.size)
        }

    @Test fun `only an explicit count survives replay without any submodule paths`() =
        runTest {
            val phone = Phone(this)
            phone.extra = ""","submoduleNotice":"skipped path","unreadableSubmoduleCount":2"""
            val id = phone.begin(phone.open())
            val next = phone.restart()
            phone.ready()
            assertEquals(
                2,
                next.state.value!!
                    .made
                    .getValue(id)
                    .unreadableSubmoduleCount,
            )
            assertTrue("skipped path" !in phone.rows.getValue(ORGANIZATION).text)
            phone.extra = ""","submoduleNotice":"skipped path""" + '"'
            val old = phone.begin(next)
            assertNull(
                next.state.value!!
                    .made
                    .getValue(old)
                    .unreadableSubmoduleCount,
            )
        }

    @Test fun `a secondary missing branch uses structured details only`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val several = project.copy(repositories = project.repositories + CreateRepository("owner/web", "next"))
            phone.refuse = "repository_branch_not_found"
            creates.edit {
                it
                    .choose(several)
                    .start("example/project", CreateStart("feature"))
                    .start("owner/web", CreateStart("release"))
                    .copy(field = field("keep"))
            }
            creates.submit(creates.state.value!!.draft)
            runCurrent()
            assertNull(creates.state.value!!.branch)
            assertNull(creates.state.value!!.repository)
            phone.details = ""","details":{"repository":"owner/web","branch":"release"}"""
            creates.submit(creates.state.value!!.draft)
            runCurrent()
            assertEquals("owner/web", creates.state.value!!.repository)
            assertEquals("release", creates.state.value!!.branch)
        }

    @Test fun `a stopped unknown receipt can only be checked and never delivers after death`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(creates.stop(id))
            val restarted = phone.restart()
            assertTrue(
                restarted.state.value!!
                    .pending
                    .getValue(id)
                    .stopped,
            )
            phone.lose = false
            assertTrue(restarted.retry(id))
            phone.ready()
            val stopped =
                phone
                    .restart()
                    .state.value!!
                    .pending
                    .getValue(id)
            assertEquals(phone.machine.id, stopped.workspaceId)
            assertTrue(!stopped.nothingMade)
            assertEquals(
                1,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `a confirmed stop while waiting for the computer allows a new create`() =
        runTest {
            val phone = Phone(this)
            phone.machine = phone.machine.copy(preparing = "computer")
            val creates = phone.open()
            val id = phone.begin(creates)
            assertEquals(
                CreateStage.Preparing,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            creates.stop(id)
            runCurrent()
            val next = phone.restart()
            assertTrue(
                next.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            phone.machine =
                phone.machine.copy(
                    id = HomePhone.id("b"),
                    errorCode = null,
                    preparing = null,
                    state = ServerValue.Known(WorkspaceState.Running),
                )
            assertTrue(next.retry(id))
            runCurrent()
            assertEquals(
                2,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(1, phone.handed.size)
        }

    @Test fun `a missing agent in the running workspace leaves a refused message in the sender`() =
        runTest {
            val phone = Phone(this)
            phone.available = false
            phone.begin(phone.open())
            phone.ready()
            val change = phone.handed.single().change
            val message = SavedSendQueue(change.head!!, change.messages).queue().messages.single()
            assertEquals(SendProblem.AgentNotSetUp, message.problem)
        }

    @Test fun `a late edit and send report that the ordinary chat now owns the field`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            creates.editPending(id) { field("still here") }
            val field =
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .field
            val commit = CompletableDeferred<Unit>()
            phone.committing = commit
            phone.ready()
            val edit = async { creates.editPending(id) { it.copy(words = Words("another word")) } }
            val send = async { creates.send(id, field) }
            runCurrent()
            assertTrue(!edit.isCompleted && !send.isCompleted)
            commit.complete(Unit)
            assertTrue(!edit.await() && !send.await())
            val destination =
                creates.state.value!!
                    .made
                    .getValue(id)
                    .chat
            val change = phone.handed.single()
            assertEquals(destination, change.chat)
            assertEquals(field, phone.drafts[destination])
            assertEquals(field, WireJson.decodeFromString<Draft>(change.change.submitted!!.rest!!))
            assertEquals(1, change.change.messages.size)
            assertEquals(
                destination,
                phone
                    .restart()
                    .state.value!!
                    .made
                    .getValue(id)
                    .chat,
            )
        }

    @Test fun `a second submission survives a permanent failure of the first workspace`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val first = phone.begin(creates)
            val original = phone.machine
            phone.machine = original.copy(id = HomePhone.id("b"))
            val second = phone.begin(creates, "second")
            creates.edit { it.copy(field = field("third")) }
            phone.machine =
                original.copy(
                    state = ServerValue.Known(WorkspaceState.Failed),
                    errorCode = "cloud_create_refused",
                )
            advanceTimeBy(6000)
            val state = creates.state.value!!
            assertEquals(CreateStage.Failed, state.pending.getValue(first).stage)
            assertEquals(
                "first",
                state.pending
                    .getValue(first)
                    .messages
                    .single()
                    .field.words.text,
            )
            assertEquals(
                "second",
                state.pending
                    .getValue(second)
                    .messages
                    .single()
                    .field.words.text,
            )
            assertEquals("third", state.draft.field.words.text)
            assertTrue(phone.handed.isEmpty())
            phone.machine = original.copy(id = HomePhone.id("c"))
            assertTrue(creates.retry(first))
            phone.ready()
            assertEquals(
                3,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(
                phone.machine.id,
                phone.handed
                    .single()
                    .chat.workspace.workspaceId,
            )
            assertEquals(
                "third",
                creates.state.value!!
                    .draft.field.words.text,
            )
        }

    @Test fun `computer preparation before a receipt waits and uses the same request`() =
        runTest {
            val phone = Phone(this)
            phone.refuse = "cloud_computer_preparing"
            val creates = phone.open()
            val id = phone.begin(creates)
            advanceTimeBy(59000)
            assertEquals(1, phone.posts.size)
            assertEquals(
                CreateStage.Preparing,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
            phone.refuse = null
            phone.ready()
            assertEquals(2, phone.posts.size)
            assertEquals(
                1,
                phone.posts
                    .map { it.headers.getValue("Idempotency-Key") }
                    .distinct()
                    .size,
            )
            assertEquals(1, phone.handed.size)
        }

    @Test fun `a visible failed create keeps its message and an empty field for later writing`() =
        runTest {
            val phone = Phone(this)
            val gate = CompletableDeferred<Unit>()
            phone.gate = gate
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(creates.showing(id, true))
            phone.refuse = "repository_branch_not_found"
            gate.complete(Unit)
            runCurrent()
            val state = creates.state.value!!
            assertTrue(state.draft.field.isEmpty)
            assertEquals(
                "first",
                state.pending
                    .getValue(id)
                    .messages
                    .single()
                    .field.words.text,
            )
            assertEquals(CreateStage.Failed, state.pending.getValue(id).stage)
            creates.editPending(id) { field("later") }
            assertTrue(
                !creates.send(
                    id,
                    creates.state.value!!
                        .pending
                        .getValue(id)
                        .field,
                ),
            )
            assertEquals(
                "later",
                phone
                    .restart()
                    .state.value!!
                    .pending
                    .getValue(id)
                    .field.words.text,
            )
        }

    @Test fun `a check begun before a stopped request answers shares its only post`() =
        runTest {
            val phone = Phone(this)
            val gate = CompletableDeferred<Unit>()
            phone.gate = gate
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(creates.stop(id))
            assertTrue(creates.retry(id))
            runCurrent()
            assertEquals(1, phone.posts.size)
            gate.complete(Unit)
            phone.ready()
            assertEquals(
                phone.machine.id,
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .workspaceId,
            )
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `a refusal at receipt authorization after a lost reply cannot release a second creation`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.lose = false
            phone.refuse = "github_cloud_access_denied"
            advanceTimeBy(16_000)
            val state = creates.state.value!!
            assertTrue(state.draft.field.isEmpty)
            val pending = state.pending.getValue(id)
            assertEquals(CreateStage.Unknown, pending.stage)
            assertEquals(CreateProblem.NoAccess, pending.problem)
            assertEquals(
                "first",
                pending.messages
                    .single()
                    .field.words.text,
            )
            creates.edit { it.copy(field = field("later")) }
            val next = phone.restart()
            phone.refuse = null
            phone.receipt = phone.document("creating")
            phone.extra = ""","submoduleNotice":"private path","unreadableSubmoduleCount":3"""
            assertTrue(next.retry(id))
            phone.ready()
            val original = phone.posts.first()
            assertTrue(original.headers.containsKey("Idempotency-Key"))
            assertTrue(
                phone.posts.all { request ->
                    request.headers["Idempotency-Key"] == original.headers["Idempotency-Key"] &&
                        request.body.contentEquals(original.body)
                },
            )
            assertEquals(
                "later",
                next.state.value!!
                    .draft.field.words.text,
            )
            assertEquals(
                3,
                next.state.value!!
                    .made
                    .getValue(id)
                    .unreadableSubmoduleCount,
            )
            assertTrue("private path" !in phone.rows.getValue(ORGANIZATION).text)
            assertEquals(1, phone.handed.size)
        }

    @Test fun `preparation without allocation allows a later missing branch to restore the field`() =
        runTest {
            val phone = Phone(this)
            phone.refuse = "cloud_computer_preparing"
            val creates = phone.open()
            creates.edit {
                it.choose(project).start("example/project", CreateStart("topic")).copy(field = field("work"))
            }
            creates.submit(creates.state.value!!.draft)
            runCurrent()
            phone.refuse = "repository_branch_not_found"
            advanceTimeBy(76_000)
            val restored = phone.restart().state.value!!
            assertEquals(CreateProblem.BranchGone, restored.problem)
            assertEquals("topic", restored.branch)
            assertEquals("work", restored.draft.field.words.text)
            assertEquals(2, phone.posts.size)
        }

    @Test fun `a lost reply before preparation still needs reconciliation`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.lose = false
            phone.refuse = "cloud_computer_preparing"
            advanceTimeBy(6000)
            phone.refuse = "repository_branch_not_found"
            advanceTimeBy(76_000)
            val state = creates.state.value!!
            assertTrue(state.draft.field.isEmpty)
            assertEquals(CreateStage.Unknown, state.pending.getValue(id).stage)
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `hidden workspace and hidden options can be rechecked by id after restart`() =
        runTest {
            for (options in listOf(false, true)) {
                val phone = Phone(this)
                val creates = phone.open()
                val id = phone.begin(creates)
                phone.hidden = !options
                phone.hiddenOptions = options
                phone.ready()
                assertTrue(phone.handed.isEmpty())
                val next = phone.restart()
                assertEquals(
                    CreateStage.Unknown,
                    next.state.value!!
                        .pending
                        .getValue(id)
                        .stage,
                )
                phone.hidden = false
                phone.hiddenOptions = false
                assertTrue(next.retry(id))
                runCurrent()
                assertEquals(1, phone.posts.size)
                assertEquals(
                    phone.machine.id,
                    phone.handed
                        .single()
                        .chat.workspace.workspaceId,
                )
            }
        }

    @Test fun `a saved stop reaches the preparing workspace after a restart`() =
        runTest {
            val phone = Phone(this)
            phone.machine = phone.machine.copy(preparing = "computer")
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(creates.stop(id))
            assertEquals(0, phone.stopCalls)
            val next = phone.restart()
            assertTrue(
                next.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            assertEquals(1, phone.stopCalls)
            phone.restart()
            assertEquals(1, phone.stopCalls)
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `a saved stop can discover a running workspace without stopping or sending`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(creates.stop(id))
            phone.detail = phone.document("running")
            val next = phone.restart()
            assertTrue(next.retry(id))
            runCurrent()
            assertTrue(
                !next.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            assertEquals(0, phone.stopCalls)
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `a failed team workspace still reports the branch refusal to its creator`() =
        runTest {
            val phone = Phone(this)
            phone.detail =
                phone.document(
                    "failed",
                    ""","teamSharing":1,"teamWriting":1,"canExecute":false,
            "readOnly":true,"canManage":true,"errorCode":"repository_branch_not_found""" + '"',
                )
            val creates = phone.open()
            phone.begin(creates)
            assertEquals(CreateProblem.BranchGone, creates.state.value!!.problem)
            assertEquals(
                "first",
                creates.state.value!!
                    .draft.field.words.text,
            )
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `a failed team workspace can confirm a stop on another phone`() =
        runTest {
            val phone = Phone(this)
            phone.detail =
                phone.document(
                    "failed",
                    ""","teamSharing":1,"teamWriting":1,"canExecute":false,
            "readOnly":true,"canManage":true,"errorCode":"cloud_create_stopped""" + '"',
                )
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            assertTrue(phone.handed.isEmpty())
        }

    private val several = project.copy(repositories = project.repositories + CreateRepository("example/web", "release"))
    private val checkouts = ""","repositories":[
        {"repository":"example/project","branch":"work","baseBranch":"topic","checkoutPath":"/app/project",
         "github":{"branch":"work","baseBranch":"topic","headSha":null,"prNumber":null,"prState":null,"prUrl":null}},
        {"repository":"example/web","branch":"work","baseBranch":"release","checkoutPath":"/app/web"}]"""

    private suspend fun startSeveral(creates: WorkspaceCreates): String {
        creates.edit {
            it
                .choose(several)
                .start("example/project", CreateStart("topic"))
                .start("example/web", CreateStart("release"))
                .copy(mergeInto = "next", field = field("first"))
        }
        return assertNotNull(creates.submit(creates.state.value!!.draft))
    }

    @Test fun `a project receipt waits for the complete matching checkout before any write`() =
        runTest {
            val identity = ""","project":{"id":"one","name":"App"}"""
            for (wrong in listOf(
                "",
                identity,
                checkouts,
                identity + checkouts.replace("example/web", "example/other"),
                identity + checkouts + ""","projectId":"other""" + '"',
            )) {
                val phone = Phone(this)
                phone.receipt = phone.document("creating", ""","projectId":"one","pinned":false""")
                phone.detail = phone.document("running", wrong)
                val creates = phone.open()
                val id = startSeveral(creates)
                advanceTimeBy(16000)
                assertTrue(phone.handed.isEmpty())
                assertTrue(phone.targets.isEmpty())
                val next = phone.restart()
                phone.detail = phone.document("running", identity + checkouts)
                assertTrue(next.retry(id))
                runCurrent()
                assertEquals(1, phone.posts.size)
                assertEquals(1, phone.handed.size)
                assertEquals(1, phone.targets.size)
            }
        }

    /** A project keeps the name its repository had when it joined. The workspace has the one GitHub gives it now. */
    @Test fun `a repository renamed since it joined its project still gets the first message`() =
        runTest {
            val phone = Phone(this)
            val renamed =
                phone.document("running", ""","projectId":"one"""").replace("example/project", "example/renamed")
            phone.receipt = renamed.replace("running", "creating")
            phone.detail = renamed
            val creates = phone.open()
            phone.begin(creates)
            advanceTimeBy(6000)
            assertEquals(1, phone.handed.size)
            assertEquals(1, phone.posts.size)
        }

    @Test fun `a renamed repository of several is known by its number`() =
        runTest {
            val phone = Phone(this)
            val numbered =
                several.copy(
                    repositories =
                        several.repositories.zip(
                            listOf("71", "72"),
                        ) { it, id -> it.copy(repositoryId = id) },
                )

            fun report(number: String?) {
                val github = number?.let { ""","github":{"repositoryId":"$it"}""" }.orEmpty()
                val now =
                    checkouts.replace(
                        """"example/web","branch":"work"""",
                        """"example/renamed"$github,"branch":"work"""",
                    )
                phone.detail = phone.document("running", ""","projectId":"one"""" + now)
            }
            phone.receipt = phone.document("creating", ""","projectId":"one"""")
            report(null)
            val creates = phone.open()
            creates.edit { it.choose(numbered).copy(field = field("first")) }
            val id = assertNotNull(creates.submit(creates.state.value!!.draft))
            advanceTimeBy(60_000)

            fun stage() =
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .stage
            assertEquals(CreateStage.Creating, stage())
            report("404")
            advanceTimeBy(20_000)
            assertEquals(CreateStage.Unknown, stage())
            assertTrue(phone.handed.isEmpty())
            report("72")
            assertTrue(creates.retry(id))
            runCurrent()
            assertEquals(1, phone.handed.size)
            assertEquals(1, phone.posts.size)
        }

    @Test fun `a replay with a different project id cannot be delivered to a matching repository`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.lose = false
            phone.receipt = phone.document("creating", ""","projectId":"elsewhere","pinned":false""")
            val next = phone.restart()
            phone.ready()
            assertTrue(phone.handed.isEmpty())
            assertEquals(
                CreateStage.Unknown,
                next.state.value!!
                    .pending
                    .getValue(id)
                    .stage,
            )
        }

    @Test fun `a confirmed target survives storage loss and a stale checkout report`() =
        runTest {
            val phone = Phone(this)
            phone.receipt = phone.document("creating", ""","projectId":"one","pinned":false""")
            phone.detail = phone.document("running", ""","projectId":"one"""" + checkouts)
            val creates = phone.open()
            phone.rejectTransfer = true
            val id = startSeveral(creates)
            runCurrent()
            val body =
                WireJson.decodeFromString<JsonObject>(
                    phone.posts
                        .single()
                        .body!!
                        .decodeToString(),
                )
            assertTrue("repository" !in body)
            assertEquals(JsonPrimitive(project.id), body["projectId"])
            assertTrue(creates.storageFailed.value)
            assertTrue(phone.handed.isEmpty())
            phone.rejectTransfer = false
            val made =
                phone
                    .restart()
                    .state.value!!
                    .made
                    .getValue(id)
            assertEquals("next", made.workspace.checkout.baseBranch)
            assertEquals(
                "release",
                made.workspace.repositories
                    ?.last()
                    ?.baseBranch,
            )
            assertEquals(1, phone.targets.size)
        }

    @Test fun `a rejected stop write leaves the previous owner and a later saved stop survives`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.full = true
            assertTrue(!creates.stop(id))
            assertTrue(creates.storageFailed.value)
            assertTrue(
                !creates.state.value!!
                    .pending
                    .getValue(id)
                    .stopped,
            )
            phone.full = false
            val next = phone.restart()
            assertTrue(next.stop(id))
            runCurrent()
            assertTrue(
                next.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `retrying a stopped request after a hidden detail still stops only a creating workspace`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.hidden = true
            assertTrue(creates.stop(id))
            runCurrent()
            val next = phone.restart()
            phone.hidden = false
            assertTrue(next.retry(id))
            runCurrent()
            assertTrue(
                next.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            assertEquals(1, phone.stopCalls)
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `a failed confirmation write cannot strand a saved stop`() =
        runTest {
            val phone = Phone(this)
            val creates = phone.open()
            val id = phone.begin(creates)
            assertTrue(creates.stop(id))
            phone.full = true
            runCurrent()
            phone.full = false
            advanceTimeBy(15000)
            assertTrue(
                creates.state.value!!
                    .pending
                    .getValue(id)
                    .nothingMade,
            )
            assertEquals(1, phone.stopCalls)
            assertTrue(phone.handed.isEmpty())
        }

    @Test fun `an older replay has no count and uses the same request after a lost receipt`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val id = phone.begin(phone.open())
            phone.receipt = phone.document("creating", ""","pinned":false""")
            phone.extra = ""","submoduleNotice":"skipped entries""" + '"'
            phone.lose = false
            val next = phone.restart()
            phone.ready()
            assertEquals(2, phone.posts.size)
            val first = phone.posts.first()
            val replay = phone.posts.last()
            assertTrue(first.body.contentEquals(replay.body))
            assertTrue(first.headers["Idempotency-Key"] == replay.headers["Idempotency-Key"])
            assertEquals(
                "workspace-title-code-points, workspace-repositories-v1",
                replay.headers["X-Zeros-Client-Features"],
            )
            assertNull(
                next.state.value!!
                    .made
                    .getValue(id)
                    .unreadableSubmoduleCount,
            )
            assertTrue("skipped entries" !in phone.rows.getValue(ORGANIZATION).text)
        }

    @Test fun `an access check can require Pro even after a receipt was saved`() =
        runTest {
            val phone = Phone(this)
            phone.lose = true
            val creates = phone.open()
            val id = phone.begin(creates)
            phone.lose = false
            phone.refuse = "pro_required"
            advanceTimeBy(6000)
            val pending =
                phone
                    .restart()
                    .state.value!!
                    .pending
                    .getValue(id)
            assertEquals(CreateStage.Unknown, pending.stage)
            assertEquals(CreateProblem.Pro, pending.problem)
            assertEquals(
                "first",
                pending.messages
                    .single()
                    .field.words.text,
            )
            assertTrue(phone.handed.isEmpty())
        }
}
