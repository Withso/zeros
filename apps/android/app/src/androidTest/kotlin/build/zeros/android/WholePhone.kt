package build.zeros.android

import android.accessibilityservice.AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
import android.accessibilityservice.AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
import android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE
import android.view.accessibility.AccessibilityNodeInfo.ACTION_FOCUS
import android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD
import android.view.accessibility.AccessibilityNodeInfo.EXTRA_DATA_TEXT_CHARACTER_LOCATION_ARG_LENGTH
import android.view.accessibility.AccessibilityNodeInfo.EXTRA_DATA_TEXT_CHARACTER_LOCATION_ARG_START_INDEX
import android.view.accessibility.AccessibilityNodeInfo.EXTRA_DATA_TEXT_CHARACTER_LOCATION_KEY
import android.view.accessibility.AccessibilityWindowInfo
import androidx.test.platform.app.InstrumentationRegistry

/**
 * The phone as a person sees and touches it, with the windows of Android and of other apps. A Compose rule knows only
 * those of the test.
 */
internal class WholePhone {
    private val automation =
        InstrumentationRegistry.getInstrumentation().uiAutomation.apply {
            serviceInfo = serviceInfo.apply { flags = flags or FLAG_RETRIEVE_INTERACTIVE_WINDOWS }
        }

    fun run(command: String): String =
        AutoCloseInputStream(automation.executeShellCommand(command)).bufferedReader().use { it.readText() }

    fun capture() = checkNotNull(automation.takeScreenshot())

    fun save(name: String) {
        SystemClock.sleep(SETTLED)
        Screenshots.save(capture(), name)
    }

    /** The window on top comes first. */
    private fun shown(): Sequence<AccessibilityNodeInfo> {
        forget()
        return automation.windows
            .asSequence()
            .mapNotNull { it.root }
            .flatMap(::all)
            .filter { it.isVisibleToUser }
    }

    /** Android keeps what it saw before, also of a window that has changed since. */
    private fun forget() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            automation.clearCache()
        } else {
            automation.serviceInfo = automation.serviceInfo
        }
    }

    private fun all(node: AccessibilityNodeInfo): Sequence<AccessibilityNodeInfo> =
        sequence {
            yield(node)
            for (index in 0 until node.childCount) node.getChild(index)?.let { yieldAll(all(it)) }
        }

    private val AccessibilityNodeInfo.words get() = listOfNotNull(text, contentDescription).map { "$it" }
    private val AccessibilityNodeInfo.place get() = Rect().also(::getBoundsInScreen)

    private fun places(words: Regex): List<Rect> =
        shown()
            .filter { node -> node.words.any(words::matches) }
            .map { it.place }
            .filterNot { it.isEmpty }
            .toList()

    fun isThere(words: String): Boolean = places(Regex(words)).isNotEmpty()

    private fun launcher() = shown().filter { it.packageName == "com.android.launcher3" }

    private val AccessibilityNodeInfo.launcherId get() = viewIdResourceName?.substringAfterLast('/')

    private fun inAllApps(): Boolean =
        launcher().any {
            it.launcherId == "apps_view" || it.launcherId == "apps_list_view" ||
                it.launcherId == "search_container_all_apps" || it.className?.endsWith("RecyclerView") == true
        }

    fun launcherIcon(
        label: String,
        screen: Rect,
    ): Rect? {
        val original = automation.serviceInfo.flags
        try {
            automation.serviceInfo =
                automation.serviceInfo.apply {
                    flags = original or FLAG_REPORT_VIEW_IDS or FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                }
            press("KEYCODE_HOME")
            launcherPlace { it.isLongClickable || it.launcherId == "workspace" || it.launcherId == "hotseat" }
            press("KEYCODE_ALL_APPS")
            launcherItem(label)?.let { return it }

            // Quickstep can return to Home during the transition. Swiping again in All Apps can close it.
            if (!inAllApps() && launcher().any()) {
                val x = screen.centerX()
                run("input swipe $x ${screen.height() * 7 / 8} $x ${screen.height() / 8} 300")
                launcherItem(label)?.let { return it }
            }
            return searchApps(label)
        } finally {
            automation.serviceInfo = automation.serviceInfo.apply { flags = original }
        }
    }

    fun launcherItem(
        label: String,
        scroll: Boolean = false,
    ): Rect? = launcherPlace(scroll) { !it.isEditable && label in it.words }

    private fun launcherPlace(
        scroll: Boolean = false,
        matches: (AccessibilityNodeInfo) -> Boolean,
    ): Rect? {
        val start = SystemClock.uptimeMillis()
        var steadySince = start
        var nextPage = start + SETTLED
        var before: Rect? = null
        while (SystemClock.uptimeMillis() - start < LAUNCHER_WAIT) {
            val now =
                launcher()
                    .filter(matches)
                    .map { it.place }
                    .firstOrNull { !it.isEmpty }
            if (now != before) steadySince = SystemClock.uptimeMillis()
            if (now != null && SystemClock.uptimeMillis() - steadySince >= SETTLED) return now
            before = now
            if (scroll && now == null && SystemClock.uptimeMillis() >= nextPage) {
                // Move only the app list, and only while it offers another page.
                val apps =
                    launcher().firstOrNull { it.collectionInfo != null && ACTION_SCROLL_FORWARD in it.actionList }
                apps?.performAction(ACTION_SCROLL_FORWARD.id)
                nextPage = SystemClock.uptimeMillis() + SETTLED
            }
            SystemClock.sleep(PAUSE)
        }
        return null
    }

    /** A launcher can accept a search without finding the app. Restore the list before scrolling it. */
    private fun searchApps(label: String): Rect? {
        if (!inAllApps()) return null
        val search = launcher().firstOrNull { it.isEditable }
        if (search != null) {
            search.performAction(ACTION_FOCUS)
            val text = Bundle().apply { putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, label) }
            if (search.refresh() && search.performAction(ACTION_SET_TEXT, text)) {
                launcherItem(label)?.let { return it }
                text.putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "")
                if (search.refresh()) search.performAction(ACTION_SET_TEXT, text)
            }
        }
        return launcherItem(label, scroll = true)
    }

    /** Where [words], a pattern for all of a text or a description, stand still. */
    fun waitFor(words: String): Rect = waitForAll(words).first()

    fun waitForAll(
        words: String,
        ready: (List<Rect>) -> Boolean = { true },
    ): List<Rect> {
        val pattern = Regex(words)
        var before = emptyList<Rect>()
        waitUntil({ "“$words” isn’t there, but ${shown().flatMap { it.words }.toSet()}" }) {
            val now = places(pattern).takeIf(ready).orEmpty()
            (now.isNotEmpty() && now == before).also { before = now }
        }
        return before
    }

    fun waitWithout(words: String) = waitUntil({ "“$words” stays" }) { !isThere(words) }

    fun waitUntil(
        problem: () -> String = { "it never happened" },
        condition: () -> Boolean,
    ) {
        val end = SystemClock.uptimeMillis() + LONGEST_WAIT
        while (!condition()) {
            if (SystemClock.uptimeMillis() > end) {
                save("windows-problem-$end")
                throw AssertionError(problem())
            }
            SystemClock.sleep(PAUSE)
        }
    }

    fun tap(words: String) = tap(waitFor(words))

    /** While windows move, a tap can miss. So this one comes again until [then] is there. */
    fun tapUntil(
        then: String,
        words: String,
    ) {
        val pattern = Regex(words)
        waitUntil({ "a tap on “$words” never brings “$then”" }) {
            places(pattern).firstOrNull()?.let(::tap)
            SystemClock.sleep(ANSWER)
            isThere(then)
        }
    }

    /** Again as long as [screen] is there, and never on the next one: that can show the same words. */
    fun tapToLeave(
        screen: String,
        words: String,
    ) {
        val pattern = Regex(words)
        waitFor(screen)
        waitUntil({ "a tap on “$words” never leaves “$screen”" }) {
            if (isThere(screen)) places(pattern).firstOrNull()?.let(::tap)
            SystemClock.sleep(ANSWER)
            !isThere(screen)
        }
    }

    fun tap(place: Rect) {
        run("input tap ${place.centerX()} ${place.centerY()}")
    }

    fun hold(place: Rect) {
        val point = "${place.centerX()} ${place.centerY()}"
        run("input swipe $point $point $HOLD")
    }

    /**
     * A finger takes what is at [from] to the middle of [to]. While [then] looks at it there, it is still down.
     */
    fun drag(
        from: Rect,
        to: Rect,
        then: () -> Unit,
    ) {
        val start = SystemClock.uptimeMillis()

        fun touch(
            action: Int,
            x: Float,
            y: Float,
        ) {
            val event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, x, y, 0)
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            automation.injectInputEvent(event, false)
            event.recycle()
        }
        touch(MotionEvent.ACTION_DOWN, from.exactCenterX(), from.exactCenterY())
        SystemClock.sleep(HOLD.toLong())
        for (step in 1..STEPS) {
            val part = step.toFloat() / STEPS
            val x = from.exactCenterX() + (to.exactCenterX() - from.exactCenterX()) * part
            val y = from.exactCenterY() + (to.exactCenterY() - from.exactCenterY()) * part
            touch(MotionEvent.ACTION_MOVE, x, y)
            SystemClock.sleep(FRAME)
        }
        try {
            then()
        } finally {
            touch(MotionEvent.ACTION_UP, to.exactCenterX(), to.exactCenterY())
        }
    }

    fun press(key: String) {
        run("input keyevent $key")
    }

    val hasKeyboard: Boolean
        get() = automation.windows.any { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }

    private fun field(): AccessibilityNodeInfo {
        waitUntil({ "no text can be written" }) { shown().any { it.isEditable && it.isFocused } }
        return shown().first { it.isEditable && it.isFocused }
    }

    /** All at once, because an emulator loses letters. */
    fun write(words: String) {
        val text = Bundle().apply { putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, words) }
        check(field().performAction(ACTION_SET_TEXT, text))
        waitUntil({ "“$words” wasn’t written" }) { "${field().text}" == words }
    }

    fun placeOfField(): Rect = field().place

    /** Of the letter at [index] in the field that has the cursor. While the field is laid out, its letters have no place. */
    fun placeOfLetter(index: Int): Rect {
        val asked =
            Bundle().apply {
                putInt(EXTRA_DATA_TEXT_CHARACTER_LOCATION_ARG_START_INDEX, index)
                putInt(EXTRA_DATA_TEXT_CHARACTER_LOCATION_ARG_LENGTH, 1)
            }
        var before: Rect? = null
        waitUntil({ "letter $index of “${field().text}” has no place" }) {
            val field = field()
            field.refreshWithExtraData(EXTRA_DATA_TEXT_CHARACTER_LOCATION_KEY, asked)
            @Suppress("DEPRECATION")
            val letters = field.extras.getParcelableArray(EXTRA_DATA_TEXT_CHARACTER_LOCATION_KEY)
            val now = (letters?.singleOrNull() as? RectF)?.let { letter -> Rect().also(letter::roundOut) }
            (now != null && now == before).also { before = now }
        }
        return checkNotNull(before)
    }

    private companion object {
        /** In milliseconds. */
        const val LONGEST_WAIT = 40_000L
        const val LAUNCHER_WAIT = 8_000L
        const val PAUSE = 250L
        const val SETTLED = 1_000L
        const val ANSWER = 2_000L
        const val HOLD = 900
        const val STEPS = 40
        const val FRAME = 25L
    }
}
