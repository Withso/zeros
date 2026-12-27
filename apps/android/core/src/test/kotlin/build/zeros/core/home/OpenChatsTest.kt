package build.zeros.core.home

import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatAddress
import build.zeros.core.home.HomePhone.Companion.ORGANIZATION
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.live.LiveNotice
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** The sessions of an organization, between the live connection, the lists and what the phone keeps. */
@OptIn(ExperimentalCoroutinesApi::class)
class OpenChatsTest {
    private fun home(test: suspend TestScope.(HomePhone) -> Unit) =
        runTest {
            val phone = HomePhone(this)
            phone.workspaces += listOf(workspace("a"), workspace("b"))
            phone.history.add(3)
            phone.start()
            test(phone)
        }

    private fun address(
        workspace: String,
        chat: String = "chat",
    ) = ChatAddress(WorkspaceAddress(Placement.Cloud, ORGANIZATION, id(workspace)), chat)

    private fun TestScope.show(
        phone: HomePhone,
        workspace: String,
    ): Chat {
        val chat = phone.home.chats.open(id(workspace), "chat")
        backgroundScope.launch { chat.stayCurrent() }
        runCurrent()
        return chat
    }

    private val Chat.count get() =
        state.value.transcript
            ?.messages
            ?.size

    private fun TestScope.notice(
        phone: HomePhone,
        notice: LiveNotice,
    ) {
        phone.home.notice(notice)
        runCurrent()
    }

    @Test
    fun `very long sessions that were left make room, and the ones on screen stay`() =
        home { phone ->
            val long = "x".repeat(1_000_000)
            repeat(17) { phone.history.add() }
            repeat(17) { phone.history.edit(it, long) }
            val shown = show(phone, "a")
            val chats = phone.home.chats
            val left = chats.open(id("b"), "chat")
            left.refresh()
            assertSame(left, chats.open(id("b"), "chat"))
            chats.open(id("b"), "other").refresh()
            chats.open(id("b"), "third")
            assertNotSame(left, chats.open(id("b"), "chat"))
            assertSame(shown, chats.open(id("a"), "chat"))
        }

    @Test
    fun `an open session follows the live connection`() =
        home { phone ->
            val chat = show(phone, "a")
            assertEquals(3, chat.count)
            phone.history.asked.clear()
            phone.history.add()
            notice(phone, LiveNotice.ChatsChanged(id("b"), mapOf("chat" to 2)))
            notice(phone, LiveNotice.ChatsChanged(id("a"), mapOf("other" to 2)))
            assertEquals(emptyList(), phone.history.asked)
            notice(phone, LiveNotice.ChatsChanged(id("a").uppercase(), mapOf("chat" to 2)))
            assertEquals(4, chat.count)

            for (notice in listOf(LiveNotice.ChatsChanged(id("a"), null), LiveNotice.Everything)) {
                phone.history.add()
                notice(phone, notice)
                assertEquals(phone.history.messages.size, chat.count, "$notice")
            }
            phone.history.add()
            phone.home.catchUp()
            runCurrent()
            assertEquals(7, chat.count)
        }

    @Test
    fun `the sessions that were opened last stay open`() =
        home { phone ->
            val chats = phone.home.chats
            val first = chats.open(id("a"), "0")
            for (number in 1..11) chats.open(id("a"), "$number")
            assertSame(first, chats.open(id("a").uppercase(), "0"))
            val second = chats.open(id("a"), "1")
            chats.open(id("a"), "12")
            assertSame(first, chats.open(id("a"), "0"))
            assertSame(second, chats.open(id("a"), "1"))
            chats.open(id("b"), "2")
            assertNotSame(first, chats.open(id("b"), "0"))
        }

    @Test
    fun `the end of the access to a workspace takes its sessions, also one that is just being read`() =
        home { phone ->
            val chat = show(phone, "a")
            show(phone, "b")
            assertEquals(setOf(address("a"), address("b")), phone.savedChats.saved.keys)

            val hold = CompletableDeferred<Unit>()
            phone.history.hold = hold
            phone.history.add()
            notice(phone, LiveNotice.ChatsChanged(id("a"), mapOf("chat" to 2)))
            notice(phone, LiveNotice.WorkspaceRemoved(id("a").uppercase()))
            hold.complete(Unit)
            runCurrent()
            assertEquals(setOf(address("b")), phone.savedChats.saved.keys)
            assertEquals(null, chat.count)
            assertEquals(
                404,
                chat.state.value.failure
                    ?.status,
            )
            assertNotSame(chat, phone.home.chats.open(id("a"), "chat"))
        }

    @Test
    fun `a session of an archived workspace is read but not kept`() =
        home { phone ->
            val chat = show(phone, "a")
            val other = phone.home.chats.open(id("a"), "other")
            phone.workspaces.replaceAll { if (it.id == id("a")) workspace("a", isArchived = true) else it }
            assertTrue(phone.home.refresh())
            runCurrent()
            assertEquals(emptySet(), phone.savedChats.saved.keys)

            phone.history.add()
            notice(phone, LiveNotice.ChatsChanged(id("a"), mapOf("chat" to 2)))
            assertEquals(4, chat.count)
            assertEquals(emptySet(), phone.savedChats.saved.keys)
            assertSame(chat, phone.home.chats.open(id("a"), "chat"), "it is on screen")
            assertNotSame(other, phone.home.chats.open(id("a"), "other"))

            phone.workspaces.replaceAll { if (it.id == id("a")) workspace("a") else it }
            assertTrue(phone.home.refresh())
            phone.history.add()
            notice(phone, LiveNotice.ChatsChanged(id("a"), mapOf("chat" to 3)))
            assertEquals(chat.state.value.transcript, phone.savedChats.saved[address("a")])
        }

    @Test
    fun `a session on screen says when its workspace turns out to be gone`() =
        home { phone ->
            val chat = show(phone, "a")
            phone.workspaces.removeAll { it.id == id("a") }
            phone.history.refusals += 404
            assertTrue(phone.home.refresh())
            runCurrent()
            assertEquals(null, chat.count)
            assertEquals(emptySet(), phone.savedChats.saved.keys)
        }

    @Test
    fun `the phone keeps no sessions of workspaces that left the list while the app was closed`() =
        home { phone ->
            show(phone, "a")
            show(phone, "b")
            phone.workspaces.removeAll { it.id == id("a") }
            phone.isOnline = false
            phone.start()
            assertEquals(2, phone.savedChats.saved.size, "an old list proves nothing")
            phone.isOnline = true
            phone.start()
            assertEquals(setOf(address("b")), phone.savedChats.saved.keys)
        }
}
