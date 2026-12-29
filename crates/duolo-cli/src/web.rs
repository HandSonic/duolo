//! `duolo serve --web` and `duolo web`: the UI in a browser (docs/design/web-client.md). Only the standalone command
//! for Linux servers can serve it; the desktop app leaves it out.

use std::net::IpAddr;

use anyhow::Result;
use clap::Subcommand;
use duolo_core::Paths;

#[derive(Debug, Subcommand)]
pub enum WebCmd {
    Link,
    Status,
    Revoke { id: String },
    Off,
}

#[cfg(not(all(unix, feature = "web")))]
mod served {
    use super::*;
    use duolo_core::t;

    pub fn serve(_: Paths, _: Option<IpAddr>, _: Option<u16>, _: &[String]) -> Result<()> {
        anyhow::bail!(crate::Plain(t("cli.webUnsupported")))
    }

    pub fn run(_: &Paths, _: WebCmd) -> Result<()> {
        anyhow::bail!(crate::Plain(t("cli.webUnsupported")))
    }
}

#[cfg(all(unix, feature = "web"))]
mod served {
    use super::*;
    use chrono::TimeZone;
    use duolo_core::{t, tf};
    use duolo_host::web::{Status, Wanted};
    use duolo_host::{daemon, Error};
    use serde_json::{json, Value};

    /// An error as the user reads it.
    fn plain(err: Error) -> anyhow::Error {
        crate::Plain(err.localized()).into()
    }

    pub fn serve(paths: Paths, bind: Option<IpAddr>, port: Option<u16>, origins: &[String]) -> Result<()> {
        let known = |given: &String| {
            duolo_host::web::origin(given).ok_or_else(|| crate::Plain(tf("cli.webBadOrigin", &[("origin", given)])))
        };
        let origins = origins.iter().map(known).collect::<Result<Vec<_>, _>>()?;
        let usual = Wanted::default();
        let wanted = Wanted { bind: bind.unwrap_or(usual.bind), port: port.unwrap_or(usual.port), origins };
        let host_paths = paths.clone();
        let started = |address: std::net::SocketAddr| {
            println!("{}", tf("cli.webServing", &[("address", &format!("http://{address}"))]));
            if !address.ip().is_loopback() {
                println!("{}", t("cli.webNotLoopback"));
            }
            println!("{}", t("cli.webHowToSignIn"));
        };
        daemon::run_web(&paths, wanted, started, || crate::host_state(host_paths))
            .map_err(|err| err.downcast::<Error>().map_or_else(|err| err, plain))
    }

    pub fn run(paths: &Paths, cmd: WebCmd) -> Result<()> {
        let ask = |method: &str, params: Value| -> Result<Value> {
            let answer = daemon::request(paths, method, &params).map_err(plain)?;
            Ok(answer.ok_or_else(|| crate::Plain(t("cli.webNotRunning")))?)
        };
        match cmd {
            WebCmd::Link => {
                let link = ask("web_link", Value::Null)?;
                let link = link.as_str().ok_or_else(|| crate::Plain(t("cli.webNotRunning")))?;
                println!("{link}");
                // Apart from the link, for a script that takes it.
                eprintln!("{}", t("cli.webLinkOnce"));
            }
            WebCmd::Status => {
                let status: Status = serde_json::from_value(ask("web_status", Value::Null)?)?;
                match &status.address {
                    Some(address) => {
                        println!("{}", tf("cli.webServing", &[("address", &format!("http://{address}"))]))
                    }
                    None => println!("{}", t("cli.webNotRunning")),
                }
                for origin in &status.origins {
                    println!("  {origin}");
                }
                if status.sessions.is_empty() {
                    println!("{}", t("cli.webNoSessions"));
                }
                for session in &status.sessions {
                    let used =
                        i64::try_from(session.used).ok().and_then(|at| chrono::Local.timestamp_opt(at, 0).single());
                    let used = used.map(|at| at.format("%Y-%m-%d %H:%M").to_string()).unwrap_or_default();
                    println!("{}  {used}  {}", session.id, session.name);
                }
            }
            WebCmd::Revoke { id } => {
                if ask("web_revoke", json!({ "id": id }))? != Value::Bool(true) {
                    return Err(crate::Plain(tf("cli.webNoSession", &[("id", &id)])).into());
                }
                println!("{}", t("cli.webRevoked"));
            }
            WebCmd::Off => {
                if daemon::request(paths, "web_off", &Value::Null).map_err(plain)?.is_none() {
                    duolo_host::web::forget(paths).map_err(plain)?;
                }
                println!("{}", t("cli.webOff"));
            }
        }
        Ok(())
    }
}

pub use served::{run, serve};
