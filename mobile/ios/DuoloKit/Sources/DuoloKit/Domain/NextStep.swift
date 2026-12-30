/// The line above a task's input saying what comes next once the agent is done (its changes, and a pull request). Same as
/// Android's, cases in mobile/contract/behavior.json `nextStep`.
public enum NextStep {
    /// `dismissed`: closed by the user for the changes as they are now, or delivered from this phone since.
    public static func shows(changes: Bool, deliver: Bool, working: Bool, reviewing: Bool, typing: Bool, dismissed: Bool) -> Bool {
        changes && deliver && !working && !reviewing && !typing && !dismissed
    }
}
