package build.zeros.core.chat

/** Named files come first. A segment may be the only copy with a path, or the only copy at all. */
internal fun <T : Any> messageFiles(
    named: List<T>,
    inline: List<T>,
    id: (T) -> String?,
    path: (T) -> String?,
    name: (T) -> String,
): List<T> {
    if (named.isEmpty() && inline.isEmpty()) return emptyList()
    val all = named + inline
    val byPath = all.filter { id(it) != null && path(it) != null }.associateBy(path)
    val byName = inline.associateBy(name)
    val files = linkedMapOf<Any, T>()
    for (item in all) {
        // Older clients also listed a bare filename beside the full segment.
        val file =
            when {
                id(item) != null -> item
                path(item) != null -> byPath[path(item)] ?: item
                else -> byName[name(item)] ?: item
            }
        val key = id(file)?.let { "id:$it" } ?: path(file)?.let { "path:$it" } ?: file
        val previous = files[key]
        if (previous == null || path(previous) == null) files[key] = file
    }
    return files.values.toList()
}
