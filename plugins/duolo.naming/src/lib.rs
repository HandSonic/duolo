//! Model-generated Git branch names: a built-in plugin (docs/builtin-plugins.md). Duolo asks the plugin that
//! offers naming (`naming_providers`) for a name with the command `suggest-branch`; this one asks the user's
//! quick AI agent through `agent/ask` and cleans up the answer. When anything fails the task keeps its own
//! name.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use duolo_core::text::clean_branch_name;
use duolo_plugin_api::protocol::{method, AgentAskParams, AgentAskResult, CommandRunParams, InitializeResult};
use duolo_plugin_api::{HostApi, HostApiExt, Job, NativeEntry, NativePlugin, PluginError};
use serde_json::Value;

pub const PLUGIN_ID: &str = "duolo.naming";
const SUGGEST_BRANCH: &str = "suggest-branch";
/// How long a question may wait for the ones before it. Duolo gives a call up after 30 seconds: with less than half of
/// that left, the agent would answer nobody.
const WORTH_ASKING: Duration = Duration::from_secs(15);

const NAMING_PROMPT: &str = "Suggest a git branch name for the task below. \
Use the form <type>/<short-kebab-case-description> where <type> is one of feat, fix, refactor, docs, test, chore. \
Use English words only, at most 5 words after the slash. Reply with the branch name only, nothing else.\n\nTask:\n";

/// The plugin's code, for the host.
pub fn entry() -> NativeEntry {
    NativeEntry {
        id: PLUGIN_ID.into(),
        manifest: None,
        make: Arc::new(|| Box::new(Naming::default())),
        own_process: false,
    }
}

#[derive(Default)]
struct Naming {
    host: Option<Arc<dyn HostApi>>,
    /// Held while the agent is asked: one question at a time.
    asking: Arc<Mutex<()>>,
}

impl NativePlugin for Naming {
    fn activate(&mut self, host: Arc<dyn HostApi>) -> Result<InitializeResult, PluginError> {
        self.host = Some(host);
        Ok(InitializeResult { commands: vec![SUGGEST_BRANCH.into()], hooks: vec![], events: vec![] })
    }

    /// A job, not a command: an agent may take longer to answer than a plugin's thread may be busy, which would count
    /// as this plugin hanging.
    fn command_job(&mut self, params: &CommandRunParams) -> Option<Job> {
        if params.command != SUGGEST_BRANCH {
            return None;
        }
        let (host, asking) = (self.host.clone()?, self.asking.clone());
        let request = params.args.first().map(|a| a.trim().to_string()).unwrap_or_default();
        Some(Box::new(move || {
            let Some(_turn) = turn(&asking, WORTH_ASKING) else { return Ok(Value::Null) };
            Ok(suggest(host.as_ref(), &request).map_or(Value::Null, Value::String))
        }))
    }
}

/// Waits until nobody else asks; `None` when that took `within` or longer.
fn turn(asking: &Mutex<()>, within: Duration) -> Option<MutexGuard<'_, ()>> {
    let since = Instant::now();
    let turn = asking.lock().unwrap_or_else(PoisonError::into_inner);
    (since.elapsed() < within).then_some(turn)
}

/// A branch name for `request`, or `None`.
fn suggest(host: &dyn HostApi, request: &str) -> Option<String> {
    if request.is_empty() {
        return None;
    }
    let ask = AgentAskParams { prompt: format!("{NAMING_PROMPT}{request}") };
    let answer: AgentAskResult = host.call_as(method::AGENT_ASK, ask).ok()?;
    clean_branch_name(&answer.text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use duolo_plugin_api::protocol::ErrorCode;
    use serde_json::json;

    /// Answers `agent/ask` with a fixed text, or fails.
    struct Agent(Option<&'static str>);

    impl HostApi for Agent {
        fn call(&self, method: &str, params: Value) -> Result<Value, PluginError> {
            assert_eq!(method, method::AGENT_ASK);
            assert!(params["prompt"].as_str().unwrap().ends_with("Export orders"));
            match self.0 {
                Some(text) => Ok(json!({ "text": text })),
                None => Err(PluginError::new(ErrorCode::CommandFailed, "no agent")),
            }
        }
    }

    fn run(agent: Agent, args: &[&str]) -> Result<Value, PluginError> {
        let mut plugin = Naming::default();
        plugin.activate(Arc::new(agent)).unwrap();
        let args = args.iter().map(|a| a.to_string()).collect();
        let params = CommandRunParams { command: SUGGEST_BRANCH.into(), task: None, agent: None, args };
        plugin.command_job(&params).unwrap()()
    }

    #[test]
    fn uses_the_agents_answer() {
        assert_eq!(run(Agent(Some("`feat/Order CSV export`")), &["Export orders"]), Ok(json!("feat/order-csv-export")));
    }

    #[test]
    fn a_question_that_waited_too_long_is_not_asked() {
        let asking = Mutex::new(());
        let short = Duration::from_millis(50);
        std::thread::scope(|scope| {
            let before = turn(&asking, WORTH_ASKING).unwrap();
            let waiting = scope.spawn(|| turn(&asking, short).is_none());
            std::thread::sleep(short * 6);
            drop(before);
            assert!(waiting.join().unwrap());
        });
        assert!(turn(&asking, WORTH_ASKING).is_some(), "the next one's turn");
    }

    #[test]
    fn gives_nothing_when_it_cannot() {
        assert_eq!(run(Agent(None), &["Export orders"]), Ok(Value::Null));
        assert_eq!(run(Agent(Some("feat/x")), &["  "]), Ok(Value::Null));
        assert_eq!(run(Agent(Some("feat/x")), &[]), Ok(Value::Null));
        let mut plugin = Naming::default();
        plugin.activate(Arc::new(Agent(None))).unwrap();
        let other = CommandRunParams { command: "other".into(), task: None, agent: None, args: vec![] };
        assert!(plugin.command_job(&other).is_none() && plugin.command(other).is_err());
    }
}
