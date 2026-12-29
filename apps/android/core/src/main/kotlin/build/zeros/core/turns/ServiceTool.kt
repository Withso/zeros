package build.zeros.core.turns

import kotlinx.serialization.json.JsonElement

/** A tool of a connected service, and what it was asked for. */
internal class ServiceTool(
    val server: String,
    val tool: String,
    val input: JsonElement?,
)

/** Codex and Cursor name the service in the input, Claude in the name of the tool: `mcp__linear__create_issue`. */
internal fun Entry.Call.serviceTool(): ServiceTool? {
    if (kind != "mcp") return null
    val server = input["server"].string
    val tool = input["tool"].string
    if (server != null && tool != null) return serviceTool(server, tool, input["arguments"])
    val provider = input["providerIdentifier"].string
    val name = input["toolName"].string
    if (provider != null && name != null && !provider.startsWith("mcp__")) {
        return serviceTool(provider, name, input["args"])
    }
    return listOf(name, provider, title).firstNotNullOfOrNull { value ->
        val parts = value?.let { QUALIFIED.matchEntire(it.trim()) }?.groupValues
        parts?.let { serviceTool(it[1], it[2], input["args"].fields ?: rawInput) }
    }
}

/** Zeros has a gateway that stands before other servers. It puts their name in front of the tool. */
private fun serviceTool(
    server: String,
    tool: String,
    input: JsonElement?,
): ServiceTool? {
    val behind = if (server == GATEWAY) tool.split("__", limit = 2).takeIf { it.size == 2 } else null
    val (name, own) = behind ?: listOf(server, tool)
    return if (name.isEmpty() || own.isEmpty()) null else ServiceTool(name, own, input)
}

/**
 * What a call did, as a person would say it: "Created an issue in Linear". Where the name of the tool says no such
 * thing, "Used code review in Linear".
 */
internal fun ServiceTool.said(
    app: String?,
    action: String?,
    isRunning: Boolean,
): String {
    val service = app ?: serviceName()
    val place = if (isOwn) "" else " in $service"
    val words = spoken(action ?: tool.replace('.', ' ')).withoutName(service)
    val verb = words.substringBefore(' ')
    val thing = words.substringAfter(' ', missingDelimiterValue = "")
    if (thing.isEmpty() || !isVerb(verb)) return inTense("Use $words$place", isRunning)
    val told =
        when {
            verb in LOOKING -> "Read $thing"
            verb in CHANGING && isOne(thing) -> "$verb ${article(thing)} $thing"
            else -> words
        }
    return inTense(told + place, isRunning)
}

/** The tools that Zeros gives to every agent. Their service has no name that a person knows. */
internal val ServiceTool.isOwn: Boolean get() = server in OWN_SERVERS

private fun ServiceTool.serviceName(): String {
    val name = server.replace(CLOUD_ID, "").removePrefix("claude_ai_")
    val words = name.replace(SEPARATORS, " ").trim().ifEmpty { server }
    return KNOWN_NAMES[words.lowercase()] ?: words.replaceFirstChar(Char::uppercaseChar)
}

/** `createIssue`, `create_issue` and `create-issue` are all "create issue". */
internal fun spoken(name: String): String =
    name
        .replace(HUMPS, " ")
        .replace(SEPARATORS, " ")
        .trim()
        .lowercase()

/** Some services put their own name in front of each tool: `notion-create-pages`. */
private fun String.withoutName(service: String): String {
    val rest = removePrefix(service.lowercase() + " ")
    return rest.ifEmpty { this }
}

/** "an issue" and "a comment to an issue", but "labels" and "access" without an article. */
private fun isOne(thing: String): Boolean {
    val head = thing.split(BEFORE_MORE, limit = 2).first()
    return !head.endsWith("s") && " and " !in head
}

private fun article(thing: String): String = if (OPEN_SOUND.containsMatchIn(thing)) "an" else "a"

private const val GATEWAY = "zeros-gateway"
private val OWN_SERVERS = setOf("zeros_workspace", "zeros_local", "design-draft")
private val KNOWN_NAMES = mapOf("github" to "GitHub", "gitlab" to "GitLab", "youtube" to "YouTube")
private val LOOKING = setOf("get", "fetch", "retrieve", "read", "view")
private val CHANGING = setOf("create", "add", "update", "edit", "delete", "remove", "send", "open", "close", "save")

private val QUALIFIED = Regex("(?:MCP )?mcp__(.+?)__(.+)")

/** In the cloud, the id of a server stands behind its name. */
private val CLOUD_ID = Regex("_[0-9a-f]{32}$")
private val SEPARATORS = Regex("[_\\s-]+")
private val BEFORE_MORE = Regex(" (?:to|from|in|for|by|with|on|of) ")
private val OPEN_SOUND = Regex("^(?:[aeio]|u(?!s|ni|rl))")
private val HUMPS = Regex("(?<=[a-z0-9])(?=[A-Z])")
