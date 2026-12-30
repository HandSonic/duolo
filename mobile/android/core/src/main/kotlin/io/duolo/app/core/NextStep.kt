package io.duolo.app.core

/** The line above a task's input saying what comes next once the agent is done (its changes, and a pull request). Same
 *  as iOS's, cases in mobile/contract/behavior.json `nextStep`. */
object NextStep {
    /** [dismissed]: closed by the user for the changes as they are now, or delivered from this phone since. */
    fun shows(changes: Boolean, deliver: Boolean, working: Boolean, reviewing: Boolean, typing: Boolean, dismissed: Boolean): Boolean =
        changes && deliver && !working && !reviewing && !typing && !dismissed
}
