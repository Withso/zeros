package build.zeros.core.turns

/**
 * Says what an agent wanted to do ("Run the iOS tests") as something that happens now ("Running the iOS tests") or that
 * is over ("Ran the iOS tests"). Words that begin with no verb from the table stay as they are.
 */
internal fun inTense(
    text: String,
    isRunning: Boolean,
): String {
    val first = WORD.matchAt(text, 0) ?: return text
    val verb = forms[first.value.lowercase()] ?: return text
    val rest = text.substring(first.range.last + 1)
    return verb.said(isRunning).replaceFirstChar(Char::uppercaseChar) + rest.withOtherVerbs(isRunning)
}

/** If [inTense] can say [word]. */
internal fun isVerb(word: String): Boolean = word.lowercase() in forms

/** "Build and test the app" has two verbs, "Check build and test output" only one. */
private fun String.withOtherVerbs(isRunning: Boolean): String {
    var endOfVerb = 0
    return JOINT.replace(this) { joint ->
        val word = joint.groupValues[2]
        val verb = forms[word]?.takeIf { it.base == word && (joint.range.first == endOfVerb || word !in ALSO_NOUNS) }
        if (verb == null) {
            joint.value
        } else {
            endOfVerb = joint.range.last + 1
            joint.groupValues[1] + verb.said(isRunning)
        }
    }
}

private class Verb(
    val base: String,
    val past: String,
    val now: String,
) {
    fun said(isRunning: Boolean) = if (isRunning) now else past
}

private fun regular(base: String): Verb =
    when {
        base in DOUBLED -> Verb(base, base + base.last() + "ed", base + base.last() + "ing")
        base.endsWith("ee") -> Verb(base, base + "d", base + "ing")
        base.endsWith("e") -> Verb(base, base + "d", base.dropLast(1) + "ing")
        base.endsWith("y") && base[base.length - 2] !in "aeiou" -> Verb(base, base.dropLast(1) + "ied", base + "ing")
        else -> Verb(base, base + "ed", base + "ing")
    }

private val WORD = Regex("[A-Za-z]+(?![A-Za-z_./(\\-])")

private val JOINT = Regex("(,? and then |,? then |,? and |, )([a-z]+)(?![a-z_./(\\-])")

private fun wordsIn(text: String): Set<String> = text.trim().split(Regex("\\s+")).toSet()

/** Their last letter stands twice: "stopped", "stopping". */
private val DOUBLED =
    wordsIn(
        """
        commit debug drop format grep log map permit plan plot scan ship skip snap stop strip submit swap tag trim
        unwrap unzip wrap zip
        """,
    )

private val REGULAR =
    wordsIn(
        """
        accept access activate add adjust align allow analyze annotate append apply approve archive ask assemble assert
        assess attach audit authenticate await back benchmark bisect block boot browse bump cache calculate call cancel
        capture change check clarify clean clear click clone close collect combine compare compile complete
        compress compute configure confirm connect consolidate continue convert copy correct count create decode define
        delete deploy describe detect determine diagnose diff disable discard display document download dump edit
        eliminate emit enable encode ensure enter enumerate estimate evaluate examine exclude execute exercise explain
        explore export extend extract fetch fill filter finish fix flatten follow force gather generate group guard
        handle identify ignore implement import improve include increase index inline insert inspect install integrate
        investigate join kill launch link lint list listen load locate lock look lower manage mark match measure merge
        migrate mirror mock modify monitor mount move normalize notify observe open optimize order organize output pack
        parse patch pause perform pick ping place populate post prepare preview print probe process produce profile
        promote prove prune publish pull push query quote raise rebase recheck reconcile record recreate reduce
        refactor refresh register regenerate reinstall release reload remove rename render reopen repair repeat replace
        report reproduce request resolve respond restart restore resume retrieve retry return reuse revert review roll
        rotate sample save script search seed select separate serve simplify simulate sort stage start stash store
        stream study style summarize switch sync tail target test tighten toggle touch trace track train transform
        translate trigger try turn type uninstall unlock unpack unstage update upgrade upload use validate verify view
        visit visualize wait walk warm watch wire
        """,
    )

/** After "and" they are more often a thing than a verb. */
private val ALSO_NOUNS =
    wordsIn(
        """
        access benchmark block build cache call change click commit diff document download dump edit export
        format group guard import index link lint load lock log map mark match merge mock monitor mount order
        output pack patch pick place plan plot post preview probe process produce profile pull query quote
        record release report request reset return review roll sample script seed sort split stage stash store
        stream study style switch sync tag tail target test touch trace track train trigger try turn type
        upgrade upload use visit walk wire
        """,
    )

private val IRREGULAR =
    listOf(
        Verb("begin", "began", "beginning"),
        Verb("bring", "brought", "bringing"),
        Verb("build", "built", "building"),
        Verb("catch", "caught", "catching"),
        Verb("checkout", "checked out", "checking out"),
        Verb("choose", "chose", "choosing"),
        Verb("cut", "cut", "cutting"),
        Verb("do", "did", "doing"),
        Verb("draw", "drew", "drawing"),
        Verb("find", "found", "finding"),
        Verb("get", "got", "getting"),
        Verb("give", "gave", "giving"),
        Verb("go", "went", "going"),
        Verb("hide", "hid", "hiding"),
        Verb("keep", "kept", "keeping"),
        Verb("leave", "left", "leaving"),
        Verb("let", "let", "letting"),
        Verb("make", "made", "making"),
        Verb("overwrite", "overwrote", "overwriting"),
        Verb("put", "put", "putting"),
        Verb("read", "read", "reading"),
        Verb("rebuild", "rebuilt", "rebuilding"),
        Verb("redo", "redid", "redoing"),
        Verb("rerun", "reran", "rerunning"),
        Verb("reset", "reset", "resetting"),
        Verb("rewrite", "rewrote", "rewriting"),
        Verb("run", "ran", "running"),
        Verb("see", "saw", "seeing"),
        Verb("send", "sent", "sending"),
        Verb("set", "set", "setting"),
        Verb("show", "showed", "showing"),
        Verb("shut", "shut", "shutting"),
        Verb("split", "split", "splitting"),
        Verb("take", "took", "taking"),
        Verb("tell", "told", "telling"),
        Verb("think", "thought", "thinking"),
        Verb("tie", "tied", "tying"),
        Verb("undo", "undid", "undoing"),
        Verb("write", "wrote", "writing"),
    )

/** Every verb under each of its forms, because some agents already say "Running". */
private val forms: Map<String, Verb> =
    (IRREGULAR + (REGULAR + DOUBLED).map(::regular)).let { verbs ->
        verbs.associateBy { it.past } + verbs.associateBy { it.now } + verbs.associateBy { it.base }
    }
