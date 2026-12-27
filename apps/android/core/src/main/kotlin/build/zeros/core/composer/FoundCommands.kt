package build.zeros.core.composer

import build.zeros.core.link.LinkFrame
import build.zeros.core.link.text
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.mapNotNull

/** Whether it says which commands and skills the agent of a session has. */
internal val LinkFrame.isCommands: Boolean
    get() = update?.text("sessionUpdate") == "available_commands_update"

/** What the running agent of [chatId] says it knows. Each time it names all of them. */
public fun Flow<LinkFrame>.commands(chatId: String): Flow<List<SlashCommand>> =
    filter { it.isCommands && it.fields.text("chatId") == chatId }.mapNotNull { commandsFound(it.fields) }
