package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.HttpResponse
import build.zeros.core.Organization
import build.zeros.core.OrganizationWorkspaceCapabilities
import build.zeros.core.auth.exception
import build.zeros.core.home.HomePhone.Companion.workspace
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CreateCatalogTest {
    private val paths = mutableListOf<String>()
    private val catalog =
        CreateCatalog(
            CloudClient("https://api.example.com") {
                paths += it.url
                val body =
                    when (it.url.substringAfterLast('/')) {
                        "branches" -> {
                            """{"branches":[{"name":"feature","isDefault":false},{"name":"main","isDefault":true}]}"""
                        }

                        "pulls" -> {
                            """{"pullRequests":[
                {"number":9,"title":"Change 9","url":"https://github.com/owner/project/pull/9","isDraft":true,
                "headBranch":"feature-9","baseBranch":"main","headRepository":"fork/project"},
                {"number":8,"title":"Change 8","url":"https://github.com/owner/project/pull/8","isDraft":false,
                "headBranch":"gone","baseBranch":"main","headRepository":null}]}"""
                        }

                        "cloud-projects" -> {
                            """{"projects":[{"id":"one","organizationId":"org","level":"organization",
                "name":"App","repositories":[{"repository":"owner/project","defaultBranch":"main"},
                {"repository":"owner/web","defaultBranch":null}],"readyCopy":"building"}],"base":{"state":"ready"}}"""
                        }

                        "agent-connections" -> {
                            """{"connections":[{"provider":"codex","models":["gpt-6.1-sol"],"connected":true}]}"""
                        }

                        else -> {
                            throw HttpResponse(404, emptyMap(), "{}".encodeToByteArray()).exception(Instant.EPOCH)
                        }
                    }
                HttpResponse(200, emptyMap(), body.encodeToByteArray())
            },
            "org",
        )

    @Test fun `search keeps the default first and never continues a fork or a missing head`() =
        runTest {
            val repo = "owner/project"
            assertEquals("main", catalog.branches(repo).first().name)
            assertEquals("feature", catalog.branches(repo, "ATU").single().name)
            assertNull(catalog.pulls(repo, "#9").single().start(repo))
            assertNull(catalog.pulls(repo, "gone").single().start(repo))
            assertFailsWith<CloudFailure> { catalog.branches("owner/extra/project") }
            assertEquals(4, paths.size)
            assertEquals(
                "https://api.example.com/v1/cloud-v2/organizations/org/github/repositories/owner/project/pulls",
                paths.last(),
            )
        }

    @Test fun `only a writable workspace of this member and organization supplies efforts`() =
        runTest {
            val owned = workspace("a").copy(organizationId = "org", canExecute = true, readOnly = false)
            val choices =
                CreateCatalog(
                    CloudClient("https://api.example.com") {
                        assertEquals("https://api.example.com/v1/cloud-v2/workspaces/${owned.id}/agent-options", it.url)
                        val body = """{"workspaceId":"${owned.id}","agents":[
                {"id":"claude","name":"Claude","available":true,
                "defaultModel":"claude-sonnet-5-5[1m]","models":[
                {"id":"claude-sonnet-5-5[1m]","label":"Claude Sonnet 5.5",
                "effortLevels":["low","medium","high","xhigh","max"]},
                {"id":"claude-haiku-4-5","label":"Claude Haiku 4.5","effortLevels":[]}]}],
                "permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"}],
                "defaultPermissionMode":"bypass"}"""
                        HttpResponse(200, emptyMap(), body.encodeToByteArray())
                    },
                    "org",
                ).agents(
                    "me",
                    listOf(
                        owned.copy(id = "shared", creatorUserId = "other"),
                        owned.copy(id = "read", readOnly = true),
                        owned.copy(id = "other", organizationId = "elsewhere"),
                        owned,
                    ),
                )
            assertEquals(
                "high",
                choices.offered
                    .single()
                    .models
                    .first()
                    .effortLevels[2],
            )
        }

    @Test fun `projects keep all repositories and a first workspace only knows connected model names`() =
        runTest {
            val project = catalog.projects().projects.single()
            assertEquals(2, project.repositories.size)
            val choice = catalog.agents("me", emptyList()).choice(null)
            assertEquals("gpt-6.1-sol", choice?.model)
            assertNull(choice?.effort)
        }

    @Test fun `connection models must also work before runtime discovery`() =
        runTest {
            val source =
                CreateCatalog(
                    CloudClient("https://api.example.com") {
                        val body = """{"connections":[
                {"provider":"claude","connected":true,"models":["claude-opus-5-6[1m]","claude-opus-5-5[1m]",
                    "claude-sonnet-5-6[1m]","claude-haiku-4-5"]},
                {"provider":"cursor","connected":true,"models":["gpt-6.1-sol","grok-4.7","grok-4.5","default"]},
                {"provider":"codex","connected":true,"models":["gpt-6.1-sol","gpt-daybreak-blue-latest",
                    "gpt-daybreak-red-latest","unlisted"]}]}"""
                        HttpResponse(200, emptyMap(), body.encodeToByteArray())
                    },
                    "org",
                )
            val options = source.agents("me", emptyList())
            val models = options.offered.associate { it.id to it.models.map { model -> model.id } }
            assertEquals(listOf("claude-opus-5-5[1m]", "claude-haiku-4-5"), models["claude"])
            assertEquals(listOf("grok-4.7", "default"), models["cursor"])
            assertEquals(listOf("gpt-6.1-sol"), models["codex"])
            val offered = options.offered.flatMap { it.models }
            assertTrue(offered.all { it.effortLevels.isEmpty() && it.supportsFast == false })
        }

    @Test fun `only an explicit refusal can mark a branch gone`() =
        runTest {
            val names = (1..100).map { """{"name":"topic$it","isDefault":false}""" }
            val client =
                CloudClient("https://api.example.com") {
                    val answer = """{"branches":[${names.joinToString()}]}"""
                    HttpResponse(200, emptyMap(), answer.encodeToByteArray())
                }
            val project = catalog.projects().projects.single()
            val limited = CreateCatalog(client, "org")
            assertEquals("other", limited.branches("owner/project", "other").single().name)
            assertTrue(limited.access(project.copy(id = null, repositories = project.repositories.take(1))).isEmpty())
            assertEquals(CreateProblem.BranchGone, createProblem("repository_branch_not_found"))
        }

    @Test fun `access checks identify the blocked repository in a project without hiding the project`() =
        runTest {
            val listing = catalog.projects()
            val project = listing.projects.single()
            val source =
                CreateCatalog(
                    CloudClient("https://api.example.com") {
                        assertEquals("POST", it.method)
                        assertTrue(it.url.endsWith("/organizations/org/cloud-projects/one/warm"))
                        if (it.method == "POST") {
                            throw HttpResponse(
                                404,
                                emptyMap(),
                                """{"error":{"code":"github_repository_unavailable",
                                    "details":{"repository":"owner/web"}}}""".encodeToByteArray(),
                            ).exception(Instant.EPOCH)
                        }
                        HttpResponse(200, emptyMap(), """{"branches":[]}""".encodeToByteArray())
                    },
                    "org",
                )
            val access = source.access(project)
            assertEquals(mapOf("owner/web" to CreateProblem.NoAccess), access)
            val org =
                Organization("org", "Org", null, "member", false, OrganizationWorkspaceCapabilities(false, true), "pro")
            val draft = CreateDraft("org").choose(project)
            assertEquals(CreateProblem.NoAccess, listing.problem(org, draft, null, access))
            assertEquals(CreateProblem.Building, listing.problem(org, draft, null))
            assertEquals(CreateProblem.Hold, listing.problem(org.copy(seat = "hold"), draft, null))
            assertEquals(CreateProblem.Pro, listing.problem(org.copy(seat = "free"), draft, null))
            assertEquals(
                CreateProblem.CloudOff,
                listing.problem(
                    org.copy(workspaceCapabilities = OrganizationWorkspaceCapabilities(true, false)),
                    draft,
                    null,
                ),
            )
            assertEquals(CreateProblem.GitHubExpired, createProblem("github_authorization_expired"))
        }

    @Test fun `connection history separates setup and expiration and an outage does not erase denial`() =
        runTest {
            val project = catalog.projects().projects.single()
            var error: String? = "github_connection_required"
            val source =
                CreateCatalog(
                    CloudClient("https://api.example.com") {
                        if (it.url.endsWith("connection?organizationId=org")) {
                            val body = """{"selectedMethod":null,"methods":{}}"""
                            HttpResponse(200, emptyMap(), body.encodeToByteArray())
                        } else {
                            val code = error
                            if (code != null) {
                                val status = if (code == "github_unavailable") 503 else 409
                                throw HttpResponse(
                                    status,
                                    emptyMap(),
                                    """{"error":{"code":"$code"}}""".encodeToByteArray(),
                                ).exception(Instant.EPOCH)
                            }
                            HttpResponse(200, emptyMap(), """{"ok":true}""".encodeToByteArray())
                        }
                    },
                    "org",
                )
            assertEquals(CreateProblem.GitHub, source.access(project)[project.key])
            error = null
            assertTrue(source.access(project, refresh = true).isEmpty())
            error = "github_connection_required"
            assertEquals(CreateProblem.GitHubExpired, source.access(project, refresh = true)[project.key])
            error = "github_sso_required"
            assertEquals(CreateProblem.Sso, source.access(project, refresh = true)[project.key])
            error = "github_unavailable"
            assertFailsWith<CloudFailure> { source.access(project, refresh = true) }
            assertEquals(CreateProblem.Sso, source.access(project)[project.key])
        }

    @Test fun `an older organization distinguishes no computer from an empty list`() =
        runTest {
            val legacy =
                CreateCatalog(
                    CloudClient("https://api.example.com") {
                        if (it.url.endsWith(
                                "cloud-projects",
                            )
                        ) {
                            throw HttpResponse(404, emptyMap(), "{}".encodeToByteArray()).exception(Instant.EPOCH)
                        }
                        assertTrue(it.url.endsWith("/org/computer/repositories"))
                        HttpResponse(200, emptyMap(), """{"repositories":null}""".encodeToByteArray())
                    },
                    "org",
                )
            val listing = legacy.projects()
            val org =
                Organization("org", "Org", null, "member", false, OrganizationWorkspaceCapabilities(false, true), "pro")
            assertEquals(CreateProblem.AskAdmin, listing.problem(org, CreateDraft("org"), null))
            assertEquals(CreateProblem.Build, listing.problem(org.copy(role = "admin"), CreateDraft("org"), null))
            assertEquals(CreateProblem.NoProjects, CreateProjects(emptyList()).problem(org, CreateDraft("org"), null))
        }
}

class CreateDraftTest {
    private val repo = CreateRepository("owner/project", "main")
    private val other = CreateRepository("owner/web", null)
    private val one = CreateProject("org", "App", listOf(repo), id = "app")
    private val several = one.copy(id = "both", repositories = listOf(repo, other))
    private val picked = CreateDraft("org").choose(one).start(repo.repository, CreateStart("feature", 9, "next"))

    @Test fun `a single source continues its head into the chosen target`() {
        assertEquals("feature", picked.request().sourceBranch)
        assertEquals("next", picked.request().baseBranch)
        assertEquals("release", picked.copy(mergeInto = "release").request().baseBranch)
    }

    @Test fun `a branch starts fresh and its merge target is independent`() {
        val branch = picked.start(repo.repository, CreateStart("topic")).copy(mergeInto = "release")
        assertNull(branch.request().sourceBranch)
        assertEquals("topic", branch.request().baseBranch)
        assertNull(
            CreateDraft("org")
                .choose(one)
                .copy(mergeInto = "next")
                .request()
                .baseBranch,
        )
    }

    @Test fun `switching project drops the old starts and keeps the writing`() {
        val field =
            build.zeros.core.composer
                .Draft(
                    build.zeros.core.composer
                        .Words("first"),
                )
        val changed = picked.copy(field = field).choose(several)
        assertEquals(field, changed.field)
        assertEquals(emptyMap(), changed.starts)
        val request =
            changed
                .start(
                    repo.repository,
                    CreateStart("release"),
                ).start(other.repository, CreateStart("next"))
                .request()
        assertNull(request.repository)
        assertNull(request.sourceBranch)
        assertEquals("release", request.baseBranch)
        assertEquals("next", request.repositories?.single()?.baseBranch)
        assertFailsWith<IllegalArgumentException> { changed.choose(one.copy(organizationId = "elsewhere")) }
    }
}
