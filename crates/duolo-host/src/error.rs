use std::borrow::Cow;
use std::collections::BTreeMap;

use duolo_core::UserError;
use serde::{Deserialize, Serialize};

/// A command's error. One the user can act on carries its code and parameters, which the UI words in the
/// current language; any other has the code `internal`, and the UI shows a generic message with the English details.
/// A remote host sends it as it is (see `rpc`), so it reads back the same.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Error {
    code: Cow<'static, str>,
    params: BTreeMap<Cow<'static, str>, String>,
    message: String,
    #[serde(flatten)]
    details: Box<Details>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Details {
    /// For `internal`, the kind of error it came from (`duolo_core::errors::cause`), for the record of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cause: Option<String>,
    /// Source location where the error crossed into the host protocol.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    os_error: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host_os: Option<String>,
}

pub type Res<T> = Result<T, Error>;

impl Error {
    /// Record only methods defined by Duolo. Neither browser arguments nor free-form error messages belong here.
    pub(crate) fn record_viewer_failure(&self, method: &str) {
        if method == "ui_error"
            || self.code == "hostNotConnected"
            || (self.code == "agentNotRunning" && matches!(method, "write" | "newline"))
            || !(crate::viewer::allowed(method)
                || matches!(
                    method,
                    "snapshot" | "attach" | "resize" | "write" | "clone_project" | "clone_into_group" | "clone_repo"
                ))
        {
            return;
        }
        let mut facts = vec![("host", "web".to_string())];
        facts.extend(self.details.site.clone().map(|site| ("site", site)));
        facts.extend(self.details.stage.clone().map(|stage| ("stage", stage)));
        facts.extend(self.details.os_error.map(|code| ("os_error", code.to_string())));
        duolo_core::errors::failure_with(
            &format!("command.{method}"),
            &self.code,
            self.details.cause.as_deref(),
            facts,
        );
    }

    pub(crate) fn with_host_os(mut self, os: &str) -> Self {
        self.details.host_os = matches!(os, "linux" | "windows" | "macos").then(|| os.to_string());
        self
    }

    pub fn at_stage(mut self, stage: &'static str) -> Self {
        self.details.stage.get_or_insert_with(|| stage.to_string());
        self
    }

    #[track_caller]
    pub fn with_io(mut self, err: &std::io::Error) -> Self {
        self.details.cause = Some(format!("io.{:?}", err.kind()));
        self.details.os_error = err.raw_os_error();
        self.details.site = duolo_core::errors::site();
        self
    }

    #[track_caller]
    pub fn internal(message: String) -> Self {
        Self {
            code: "internal".into(),
            params: BTreeMap::new(),
            message,
            details: Box::new(Details { site: duolo_core::errors::site(), ..Default::default() }),
        }
    }

    /// A request a host didn't answer in time (`client::Remote::call_timeout`); `Hosts` names the host.
    pub(crate) fn timed_out(message: String) -> Self {
        Self {
            code: TIMED_OUT.into(),
            params: BTreeMap::new(),
            message,
            details: Box::new(Details { site: duolo_core::errors::site(), ..Default::default() }),
        }
    }

    /// The same, naming the host: one that reports an error of its own doesn't know what the desktop calls it.
    pub fn on_host(mut self, host: &str) -> Self {
        if let Some(name) = self.params.get_mut("host") {
            *name = host.to_string();
        }
        self
    }

    pub fn code(&self) -> &str {
        &self.code
    }

    /// In the user's language, for a terminal; the UI words it from the code itself.
    pub fn localized(&self) -> String {
        let key = format!("error.{}", self.code);
        let params: Vec<(&str, &dyn std::fmt::Display)> =
            self.params.iter().map(|(name, value)| (name.as_ref(), value as _)).collect();
        match duolo_core::tf(&key, &params) {
            // No words for it: `internal`, or a code only the UI knows.
            text if text == key || self.code == "internal" => {
                duolo_core::tf("error.internal", &[("message", &self.message)])
            }
            text => text,
        }
    }
}

/// The code of [`Error::timed_out`].
pub(crate) const TIMED_OUT: &str = "timedOut";

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<UserError> for Error {
    fn from(err: UserError) -> Self {
        let params = err.params().into_iter().map(|(k, v)| (Cow::Borrowed(k), v)).collect();
        Self { code: err.code().into(), params, message: err.to_string(), details: Box::default() }
    }
}

impl From<anyhow::Error> for Error {
    #[track_caller]
    fn from(err: anyhow::Error) -> Self {
        if let Some(duolo_plugin_host::PluginMessage(message)) = err.downcast_ref() {
            // A plugin's own words, already in the user's language: the UI shows them as they are.
            return Self {
                code: "plain".into(),
                params: BTreeMap::new(),
                message: message.clone(),
                details: Box::default(),
            };
        }
        if let Some(remote) = err.downcast_ref::<Error>() {
            // A remote host's error, passed on unchanged.
            return remote.clone();
        }
        let os_error = err.chain().find_map(|e| e.downcast_ref::<std::io::Error>()?.raw_os_error());
        let mut command = match err.chain().find_map(|e| e.downcast_ref::<UserError>()) {
            Some(user) => Self { message: format!("{err:#}"), ..user.clone().into() },
            None => Self::internal(format!("{err:#}")),
        };
        command.details.os_error = os_error;
        command.details.cause = duolo_core::errors::cause(&err);
        command
    }
}

impl From<std::io::Error> for Error {
    #[track_caller]
    fn from(err: std::io::Error) -> Self {
        anyhow::Error::from(err).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_errors_preserve_the_boundary_and_system_code() {
        let err = Error::from(anyhow::Error::from(std::io::Error::from_raw_os_error(13)));
        assert_eq!(err.details.os_error, Some(13));
        assert!(err.details.site.as_deref().is_some_and(|at| at.starts_with("duolo-host.error:")), "{err:?}");
        fn with_question_mark() -> Res<()> {
            std::io::Result::Err(std::io::Error::from_raw_os_error(13))?;
            Ok(())
        }
        let indirect = with_question_mark().unwrap_err();
        assert!(indirect.details.site.as_deref().is_some_and(|at| at.starts_with("duolo-host.error:")), "{indirect:?}");
        let json = serde_json::to_value(indirect.clone().at_stage("read")).unwrap();
        assert_eq!(json["stage"], "read");
        assert_eq!(json["os_error"], 13);
        assert_eq!(serde_json::from_value::<Error>(json).unwrap(), indirect.at_stage("read"));
        let direct = Error::internal("private".into());
        assert!(direct.details.site.as_deref().is_some_and(|at| at.starts_with("duolo-host.error:")));
    }

    #[test]
    fn reads_back_what_it_sends() {
        let err: Error = UserError::ProjectNotFound.into();
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(serde_json::from_value::<Error>(json.clone()).unwrap(), err);
        assert_eq!(json["code"], err.code());
        // Passed through anyhow unchanged.
        assert_eq!(Error::from(anyhow::Error::new(err.clone())), err);
    }
}
