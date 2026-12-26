package build.zeros.core.rooms

import build.zeros.core.AgentId
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomPhone.Companion.ADDRESS
import build.zeros.core.rooms.RoomPhone.Companion.NOW
import build.zeros.core.rooms.RoomPhone.Companion.ago
import build.zeros.core.rooms.RoomPhone.Companion.phone
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** The list of a workspace's sessions: what is in it, in which order, when it is read, and what is on screen. */
class WorkspaceRoomsTest {
    @Test
    fun `lists the sessions newest first and the closed ones apart`() =
        phone { phone ->
            phone.start()
            assertEquals(listOf("rows", "snapshots", "easing", "note"), phone.open)
            assertEquals(listOf("film", "loader"), phone.closed)
            assertEquals("Working rows", phone.room("rows").title)
            assertEquals(Instant.ofEpochMilli(ago(10.minutes)), phone.room("rows").at)
            assertFalse(phone.state.isMissed)
            assertFalse(phone.state.isLoading)
        }

    @Test
    fun `leaves out what isn't a session and what was deleted`() =
        phone({
            add("a", "One")
            add("b", "Two", kind = "chat")
            add("shell", "Terminal", kind = "terminal")
            add("side", "Beside", kind = "side")
        }) { phone ->
            phone.server.deleted += "b"
            phone.start()
            assertEquals(listOf("a"), phone.open)
        }

    @Test
    fun `a session without a real name has none, and an agent of a newer server is kept`() =
        phone({
            for (title in listOf("", "Untitled", "New chat", "  ", " Named ")) add("chat of '$title'", title)
            add("nothing", title = null)
            chat("nothing").let { it.summary = it.summary.copy(agentId = "newer") }
            chat("chat of ''").let { it.summary = it.summary.copy(agentId = "claude") }
        }) { phone ->
            phone.start()
            assertEquals(
                setOf(null, "Named"),
                phone.state.open
                    .orEmpty()
                    .map { it.title }
                    .toSet(),
            )
            assertEquals(ServerValue.Unknown("newer"), phone.room("nothing").agent)
            assertEquals(ServerValue.Known(AgentId.Claude), phone.room("chat of ''").agent)
        }

    @Test
    fun `opens on what an earlier start saved, and says when a read fails`() =
        phone { phone ->
            phone.server.say("rows", "All green.", at = NOW)
            phone.start()
            phone.follow("rows")
            phone.wait(5.seconds)
            assertEquals("All green.", phone.room("rows").line)
            val readAt = phone.state.readAt

            phone.server.isOnline = false
            phone.start()
            assertEquals(listOf("rows", "snapshots", "easing", "note"), phone.open)
            assertEquals(listOf("film", "loader"), phone.closed)
            assertEquals("All green.", phone.room("rows").line)
            assertEquals(readAt, phone.state.readAt)
            assertEquals(CloudFailure.Reason.Unreachable, phone.state.failure?.reason)
            assertTrue(phone.state.isMissed)

            phone.server.isOnline = true
            phone.wait(3.seconds)
            assertFalse(phone.state.isMissed)
        }

    @Test
    fun `knows nothing without a list, which isn't the same as none`() =
        phone { phone ->
            phone.server.isOnline = false
            phone.start()
            assertNull(phone.state.open)
            assertNull(phone.state.current)
            assertTrue(phone.state.isMissed)
        }

    @Test
    fun `forgets everything once the access ended`() =
        phone { phone ->
            phone.start()
            phone.wait(5.seconds)
            phone.server.refusals += Triple("chats", 404, "not_found")
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertNull(phone.state.open)
            assertEquals(404, phone.state.failure?.status)
            phone.server.isOnline = false
            phone.start()
            assertNull(phone.state.open)
        }

    @Test
    fun `a list that was read before a slow copy isn't replaced by it`() =
        phone { phone ->
            phone.start()
            phone.wait(5.seconds)
            phone.server.add("new", "Another device's", NOW)
            phone.start()
            assertEquals("new", phone.open?.first())
        }

    // When the list is read.

    @Test
    fun `reads the list again for a session it doesn't know, once for many notices`() =
        phone { phone ->
            phone.start()
            phone.server.news()
            phone.server.add("new", "Started on the Mac")
            repeat(5) { phone.notice("new", "rows") }
            assertEquals(emptyList(), phone.server.news())
            phone.wait(1.seconds)
            assertEquals(1, phone.server.news().count { it == "chats" })
            assertEquals("new", phone.open?.first())
        }

    @Test
    fun `doesn't ask again and again for a session that no list has`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.server.news()
            repeat(5) {
                phone.does { heard(LiveNotice.ChatsChanged(ADDRESS.workspaceId, mapOf("elsewhere" to it.toLong()))) }
                phone.wait(20.seconds)
            }
            assertEquals(listOf("chats"), phone.server.news())
        }

    @Test
    fun `messages of a session with a name are no reason to read the list`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.server.news()
            repeat(20) {
                phone.server.say("rows", "step $it")
                phone.notice("rows")
                phone.wait(1.seconds)
            }
            assertEquals(0, phone.server.news().count { it == "chats" })
        }

    @Test
    fun `looks for the name of an unnamed one now and then`() =
        phone { phone ->
            phone.server.add("fresh")
            phone.start()
            phone.server.news()
            repeat(40) {
                phone.server.say("fresh", "step $it")
                phone.notice("fresh")
                phone.wait(1.seconds)
            }
            assertEquals(2, phone.server.news().count { it == "chats" })
        }

    @Test
    fun `reads the list when an agent stops, because another device may have changed it`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.hear("rows" to LiveState.Working)
            phone.server.chat("rows").let { it.summary = it.summary.copy(title = "Rows that move") }
            phone.server.news()
            phone.hear()
            phone.wait(1.seconds)
            assertEquals("Rows that move", phone.room("rows").title)
        }

    @Test
    fun `tries again on its own while the server can't be reached, slower each time`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.server.isOnline = false
            phone.server.news()
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(60.seconds)
            assertEquals(5, phone.server.news().size)
            assertTrue(phone.state.isMissed)

            // The connection is back, so nobody waits for the next try.
            phone.server.isOnline = true
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertFalse(phone.state.isMissed)
        }

    @Test
    fun `asks nothing while nobody looks, and reads when someone comes back`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.does { leave() }
            phone.server.news()
            phone.server.add("new")
            phone.notice("new")
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.news())
            phone.does { appear() }
            assertEquals("new", phone.open?.first())
        }

    @Test
    fun `ignores what is about another workspace`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.server.news()
            phone.does { heard(LiveNotice.ChatsChanged("another", null)) }
            phone.wait(20.seconds)
            assertEquals(emptyList(), phone.server.news())
        }

    @Test
    fun `refresh waits for an answer from after it was asked`() =
        phone { phone ->
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["chats"] = hold
            phone.start()
            assertTrue(phone.state.isLoading)
            phone.server.add("new", "Later")
            val refresh = async { phone.rooms.refresh() }
            phone.wait(1.seconds)
            assertFalse(refresh.isCompleted)
            hold.complete(Unit)
            assertTrue(refresh.await())
            assertEquals("new", phone.open?.first())
        }

    // Signs and order.

    @Test
    fun `an agent at work comes first and keeps its place`() =
        phone { phone ->
            phone.start()
            phone.hear("note" to LiveState.Working, "easing" to LiveState.Queued, "snapshots" to LiveState.Waiting)
            assertEquals(listOf("easing", "note", "rows", "snapshots"), phone.open)
            assertEquals(RoomState.Working, phone.room("easing").state)
            assertEquals(RoomState.NeedsYou, phone.room("snapshots").state)
            assertEquals(RoomsMark.NeedsYou, phone.state.mark)
            phone.follow("note")
            phone.server.say("note", "Still at it")
            phone.notice("note")
            phone.wait(5.seconds)
            assertEquals(listOf("easing", "note", "rows", "snapshots"), phone.open)
        }

    @Test
    fun `an agent that finishes unseen leaves its sign until the session is shown`() =
        phone { phone ->
            phone.start()
            assertEquals("rows", phone.current)
            phone.hear("rows" to LiveState.Working, "easing" to LiveState.Working)
            phone.hear()
            assertEquals(RoomState.Read, phone.room("rows").state)
            assertEquals(RoomState.Done, phone.room("easing").state)
            phone.does { show("easing") }
            assertEquals(RoomState.Read, phone.room("easing").state)
        }

    @Test
    fun `an agent that finishes while the app is away counts too`() =
        phone { phone ->
            phone.start()
            phone.hear("rows" to LiveState.Working)
            phone.does { leave() }
            phone.hear()
            assertEquals(RoomState.Done, phone.room("rows").state)
            phone.does { appear() }
            assertEquals(RoomState.Read, phone.room("rows").state)
        }

    @Test
    fun `marked as unread holds until the session is shown again`() =
        phone { phone ->
            phone.start()
            phone.does { markUnread("rows") }
            assertEquals(RoomState.Done, phone.room("rows").state)
            phone.hear("rows" to LiveState.Working)
            phone.hear()
            assertEquals(RoomState.Done, phone.room("rows").state)
            phone.does { show("note") }
            assertEquals(RoomState.Done, phone.room("rows").state)
            phone.does { show("rows") }
            assertEquals(RoomState.Read, phone.room("rows").state)
        }

    @Test
    fun `a closed session isn't unread`() =
        phone { phone ->
            phone.start()
            phone.does { markUnread("film") }
            assertEquals(RoomState.Read, phone.room("film").state)
            phone.does { markUnread("note") }
            phone.does { close("note") }
            phone.does { undo() }
            assertEquals(RoomState.Read, phone.room("note").state)
        }

    // What is on screen.

    @Test
    fun `opens on the session that needs the person, then on one that finished, then on the last one`() =
        phone { phone ->
            phone.start()
            phone.does { show("note") }
            phone.wait(5.seconds)
            phone.start()
            assertEquals("note", phone.current)

            phone.does { markUnread("easing") }
            phone.start()
            assertEquals("easing", phone.current)

            phone.hear("snapshots" to LiveState.Waiting)
            phone.start()
            assertEquals("snapshots", phone.current)
        }

    @Test
    fun `who comes back from elsewhere sees the one that needs them, and who only looked away stays`() =
        phone { phone ->
            phone.start()
            phone.does { show("note") }
            phone.does { leave() }
            phone.hear("easing" to LiveState.Waiting)
            phone.does { appear() }
            assertEquals("note", phone.current)

            phone.does { leave() }
            phone.does { arrive() }
            phone.does { appear() }
            assertEquals("easing", phone.current)

            phone.hear("easing" to LiveState.Waiting, "rows" to LiveState.Waiting)
            phone.does { leave() }
            phone.does { arrive() }
            assertEquals("easing", phone.current)
        }

    @Test
    fun `a workspace without open sessions opens on a new one, or on a closed one where nobody may write`() =
        phone({ add("film", "First try", isClosed = true) }) { phone ->
            phone.start()
            assertEquals("new-1", phone.current)
            assertTrue(phone.room("new-1").isNew)
            phone.workspace.value = phone.workspace.value?.copy(readOnly = true)
            phone.start()
            assertEquals("film", phone.current)
        }

    @Test
    fun `an empty workspace that only may be looked at shows nothing`() =
        phone({ }) { phone ->
            phone.workspace.value = phone.workspace.value?.copy(readOnly = true)
            phone.start()
            assertEquals(emptyList(), phone.open)
            assertNull(phone.current)
        }

    @Test
    fun `another session takes the place of one that was deleted elsewhere`() =
        phone { phone ->
            phone.start()
            assertEquals("rows", phone.current)
            phone.server.delete("rows")
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertEquals("snapshots", phone.current)
        }

    @Test
    fun `one that no list has yet is asked for`() =
        phone { phone ->
            phone.start()
            phone.server.add("later", "From the Mac")
            phone.server.news()
            phone.does { show("later") }
            phone.wait(1.seconds)
            assertEquals("From the Mac", phone.state.current?.title)
        }

    @Test
    fun `one that doesn't exist gives way to another`() =
        phone { phone ->
            phone.start()
            phone.does { show("nothing") }
            phone.wait(1.seconds)
            assertEquals("rows", phone.current)
            phone.server.news()
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.news())

            phone.start(isShown = false)
            phone.does { show("nothing") }
            phone.does { appear() }
            phone.wait(2.seconds)
            assertEquals("rows", phone.current)
        }

    @Test
    fun `what was deleted elsewhere can't be brought back`() =
        phone { phone ->
            phone.start()
            phone.does { close("rows") }
            phone.server.delete("rows")
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertNull(phone.state.justClosed)
            phone.does { undo() }
            assertEquals("snapshots", phone.current)
        }

    @Test
    fun `a session that was closed elsewhere stays on screen`() =
        phone { phone ->
            phone.start()
            phone.server.chat("rows").let { it.summary = it.summary.copy(archived = true) }
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertEquals("rows", phone.current)
            assertTrue(phone.state.current?.isClosed == true)
        }

    // Rights.

    @Test
    fun `nothing can be changed without the right to`() =
        phone { phone ->
            fun rights(change: (Workspace) -> Workspace): RoomRights {
                phone.workspace.value = phone.workspace.value?.let(change)
                phone.wait(0.seconds)
                return phone.state.rights
            }
            phone.start()
            assertEquals(RoomRights(canStart = true, canEdit = true), phone.state.rights)
            assertEquals(RoomRights(canStart = true, canEdit = false), rights { it.copy(chatEdits = null) })
            assertEquals(RoomRights(), rights { it.copy(chatEdits = 1, readOnly = true) })
            assertEquals(RoomRights(), rights { it.copy(readOnly = null, archivedAt = "2026-01-02T00:00:00.000Z") })
            phone.server.news()
            phone.does {
                rename("rows", "Other")
                close("rows")
                markUnread("rows")
                start()
            }
            assertFalse(async { phone.rooms.reopen("film") }.await())
            phone.wait(5.seconds)
            assertEquals(emptyList(), phone.server.news().filter { it.startsWith("edit") })
            assertEquals("Working rows", phone.room("rows").title)
            assertEquals("rows", phone.current)
        }

    @Test
    fun `an old list saves the time it was read at, not that of a line`() =
        phone { phone ->
            phone.server.say("rows", "First")
            phone.start()
            phone.wait(5.seconds)
            val readAt = phone.state.readAt
            phone.server.say("rows", "Second")
            phone.notice("rows")
            phone.follow("rows")
            phone.wait(1.hours)
            assertEquals("Second", phone.room("rows").line)
            phone.server.isOnline = false
            phone.start()
            assertEquals(readAt, phone.state.readAt)
        }
}
