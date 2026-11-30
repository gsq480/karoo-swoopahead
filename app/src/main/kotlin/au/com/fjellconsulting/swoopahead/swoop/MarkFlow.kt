package au.com.fjellconsulting.swoopahead.swoop

/**
 * What happens after a press marks a swoop. Plain Kotlin, tested on a computer.
 *
 * 1. For 15 seconds one more press takes the mark back. A thumb lands on the Magpie field by
 *    accident often enough that a mark must not be final at once.
 * 2. Then, for 20 seconds, the Karoo asks "Aggressive bird?". A press means yes. Silence means no,
 *    so a rider who ignores the question is never slowed down.
 * 3. Then the mark is kept, with the answer.
 *
 * A mark made with the "Mark aggressive" button already has its answer, so it skips the question.
 */
class MarkFlow(val cancelMs: Long = 15_000L, val askMs: Long = 20_000L) {
    enum class Press { STARTED, CANCELLED, YES }

    /** When the mark in hand was made, or null with none. Lets a caller tell one mark from the next. */
    var startedMs: Long? = null
        private set
    private var answer: Boolean? = null

    private fun age(nowMs: Long): Long? = startedMs?.let { nowMs - it }

    /** True while the mark can still be cancelled. */
    fun cancelOpen(nowMs: Long): Boolean = age(nowMs)?.let { it < cancelMs } ?: false

    /** True while the Karoo is asking whether the bird was aggressive. */
    fun asking(nowMs: Long): Boolean {
        val age = age(nowMs) ?: return false
        return answer == null && age >= cancelMs && age < cancelMs + askMs
    }

    /**
     * A press on the field or a button. `aggressive` is true for the "Mark aggressive" button.
     * Inside the cancel window any press cancels. While asking, any press answers yes.
     * Otherwise it starts a new mark.
     */
    fun press(nowMs: Long, aggressive: Boolean = false): Press = when {
        cancelOpen(nowMs) -> { clear(); Press.CANCELLED }
        asking(nowMs) -> { clear(); Press.YES }
        else -> { startedMs = nowMs; answer = if (aggressive) true else null; Press.STARTED }
    }

    /** The answer once, when the mark is finished and should be kept. Null until then. */
    fun due(nowMs: Long): Boolean? {
        val age = age(nowMs) ?: return null
        val known = answer
        val result = when {
            known != null && age >= cancelMs -> known
            known == null && age >= cancelMs + askMs -> false
            else -> return null
        }
        clear()
        return result
    }

    /** Whole seconds left to cancel, rounded up, or null when the mark cannot be cancelled. */
    fun cancelSecondsLeft(nowMs: Long): Int? =
        if (cancelOpen(nowMs)) seconds(cancelMs - age(nowMs)!!) else null

    /** Whole seconds left to answer, rounded up, or null when nothing is being asked. */
    fun askSecondsLeft(nowMs: Long): Int? =
        if (asking(nowMs)) seconds(cancelMs + askMs - age(nowMs)!!) else null

    private fun seconds(ms: Long) = ((ms + 999) / 1000).toInt()

    private fun clear() {
        startedMs = null
        answer = null
    }
}
