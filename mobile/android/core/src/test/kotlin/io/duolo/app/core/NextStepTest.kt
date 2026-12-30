package io.duolo.app.core

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

/** The task page's next-step line, as the contract has it. Same as iOS's. */
class NextStepTest {
    private val behavior = Repo.json("mobile/contract/behavior.json")

    @Test
    fun nextStepLikeTheContract() {
        for (c in behavior.at("nextStep").at("cases").jsonArray) {
            fun flag(key: String) = c.at(key).jsonPrimitive.content == "true"
            val shows = NextStep.shows(flag("changes"), flag("deliver"), flag("working"), flag("reviewing"), flag("typing"), flag("dismissed"))
            assertEquals(c.at("name").toString(), flag("out"), shows)
        }
    }
}
