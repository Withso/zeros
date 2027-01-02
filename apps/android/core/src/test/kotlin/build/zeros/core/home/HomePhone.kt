package build.zeros.core.home

import build.zeros.core.ArchivedFilter
import build.zeros.core.CloudClient
import build.zeros.core.FakeSavedReads
import build.zeros.core.Fixtures
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.OrderedSaves
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.exception
import build.zeros.core.chat.FakeHistory
import build.zeros.core.chat.FakeSavedChats
import build.zeros.core.chat.KeptChats
import build.zeros.core.link.FakeWorkspace
import build.zeros.core.rooms.AccountEdits
import build.zeros.core.send.FakePrompts
import build.zeros.core.send.FakeSavedSends
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import java.io.IOException
import java.net.URI
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

/** One phone in one organization, with what it saved, and the app started on it again and again. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class HomePhone(
    private val test: TestScope,
) {
    val account = AccountKey("alpha", "me")
    val saved = FakeSavedReads()
    val savedChats = FakeSavedChats()
    val savedSends = FakeSavedSends()
    val hasNetwork = MutableStateFlow(true)
    val prompts = FakePrompts()
    val history = FakeHistory()
    val machine = FakeWorkspace()

    /** Who answers about sessions. */
    var sessions: suspend (HttpRequest) -> HttpResponse = history::send
    var now: Instant = Instant.ofEpochSecond(1_766_000_000)
    val clock =
        object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant = now
        }

    var isOnline = true
    val workspaces = mutableListOf<Workspace>()

    /** `repository-icons`, as the server would answer. */
    var icons = """{"icons":[]}"""

    /** What the answer of a list waits for. */
    var answer = CompletableDeferred(Unit)
    var archivedAnswer = CompletableDeferred(Unit)

    /** What a list answers instead. */
    var refusal: Int? = null
    val pictures = mutableMapOf<String, ByteArray>()
    val askedPictures = mutableListOf<String>()
    val asked = mutableListOf<String>()

    private lateinit var scope: CoroutineScope
    private lateinit var saves: OrderedSaves
    lateinit var home: OrganizationHome

    fun start(): OrganizationHome {
        if (::scope.isInitialized) scope.cancel()
        scope = test.backgroundScope + SupervisorJob()
        saves = OrderedSaves(account, saved, scope, clock)
        val client = CloudClient("https://api.example.com", ::send)
        home =
            OrganizationHome(
                account = account,
                organizationId = ORGANIZATION,
                slug = "zeros",
                client = client,
                streams = machine.streams,
                accountPictures = {
                    askedPictures += it
                    if (!isOnline) throw IOException()
                    pictures[it]
                },
                preferences = HomePreferences(account, saved, saves, scope),
                saved = saved,
                keptChats = KeptChats(account, savedChats, test.backgroundScope),
                savedSends = savedSends,
                sends = true,
                isOnline = hasNetwork,
                isCloudOff = flowOf(false),
                saves = saves,
                edits = AccountEdits(client, scope),
                scope = scope,
                clock = clock,
            )
        test.runCurrent()
        return home
    }

    private suspend fun send(request: HttpRequest): HttpResponse {
        if (!isOnline) throw IOException()
        if (request.url.substringAfterLast('/') in setOf("history", "edit", "chat-titles")) return sessions(request)
        if ("/prompts" in request.url) return prompts.send(request)
        if ("/connect?" in request.url) return machine.send(request)
        val uri = URI(request.url)
        val path = uri.path.removePrefix("/v1/cloud-v2/")
        val isArchived = "archived=${ArchivedFilter.Only.wireName}" in uri.query.orEmpty()
        asked += if (path == "workspaces") (if (isArchived) "archived" else "active") else path.substringAfterLast('/')
        if (path == "workspaces") (if (isArchived) archivedAnswer else answer).await()
        refusal?.let { throw HttpResponse(it, emptyMap(), "{}".encodeToByteArray()).exception(now) }
        val body =
            when {
                path == "workspaces" -> {
                    val rows = workspaces.filter { (it.archivedAt != null) == isArchived }
                    WireJson.encodeToString(WorkspaceListResponse(rows, teamSharing = 1, nextCursor = null))
                }

                path.endsWith("repository-icons") -> {
                    icons
                }

                path.endsWith("/start") || path.endsWith("/recover") -> {
                    val place = workspaces.indexOfFirst { it.id == path.split('/')[1] }
                    workspaces[place] = workspaces[place].copy(state = ServerValue.Known(WorkspaceState.Starting))
                    WireJson.encodeToString(WorkspaceResponse(workspaces[place]))
                }

                else -> {
                    WireJson.encodeToString(WorkspaceResponse(workspaces.first { path.endsWith(it.id) }))
                }
            }
        return HttpResponse(200, emptyMap(), body.encodeToByteArray())
    }

    companion object {
        const val ORGANIZATION = "22222222-2222-4222-8222-222222222222"

        fun id(name: String): String = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa$name"

        fun workspace(
            name: String,
            hour: Int = 0,
            isArchived: Boolean = false,
        ): Workspace =
            Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces.first().copy(
                id = id(name),
                name = name,
                title = null,
                creatorUserId = "me",
                repository = "example/project",
                following = null,
                pinned = null,
                setup = null,
                activeAt = "2026-01-02T%02d:00:00.000Z".format(hour),
                archivedAt = "2026-01-02T00:00:00.000Z".takeIf { isArchived },
            )
    }
}
