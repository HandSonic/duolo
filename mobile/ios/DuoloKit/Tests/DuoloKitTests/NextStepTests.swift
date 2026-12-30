import Foundation
import Testing

@testable import DuoloKit

/// The task page's next-step line, as the contract has it.
@Suite struct NextStepTests {
    let behavior = try! Repo.json("mobile/contract/behavior.json")

    @Test func nextStepLikeTheContract() {
        for c in behavior["nextStep"]["cases"].array {
            let shows = NextStep.shows(
                changes: c["changes"].bool, deliver: c["deliver"].bool, working: c["working"].bool,
                reviewing: c["reviewing"].bool, typing: c["typing"].bool, dismissed: c["dismissed"].bool)
            #expect(shows == c["out"].bool, "\(c["name"].string)")
        }
    }
}
