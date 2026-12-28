//! 一种 Agent 的多个账号（参考 Orca）：每个账号是一个文件夹，启动时用插件声明的环境变量（`[account].home_env`，
//! 例如 `CLAUDE_CONFIG_DIR`）指过去。只用文件夹，不读、不复制里面的令牌。
//!
//! 账号从哪里来：默认的（不设这个变量）；在 Duolo 里添加的（`~/.duolo/accounts/<插件 id>/<编号>`，
//! 对话记录等链接到默认文件夹，换了账号还能接着以前的对话）；别的软件里登录好的（`[account].import`）。

use std::path::{Path, PathBuf};

use duolo_core::process::OneShot;

use crate::manifest::AppSpec;

/// 一个账号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    /// 它的文件夹；默认账号为 None。
    pub dir: Option<PathBuf>,
    pub source: AccountSource,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccountSource {
    Default,
    /// 在 Duolo 里添加的。
    Duolo,
    /// 别的软件里登录好的（软件名）。
    App(String),
}

impl Account {
    pub fn default_account() -> Self {
        Self { dir: None, source: AccountSource::Default }
    }

    /// 标识：文件夹的路径，默认账号是空字符串（`settings.json` 里记的就是这个）。
    pub fn id(&self) -> String {
        self.dir.as_ref().map(|d| d.display().to_string()).unwrap_or_default()
    }
}

/// 别的软件里的账号文件夹：路径里的一段 `*` 是每个账号一个的文件夹，按名字排序。
pub(crate) fn imported(spec: &AppSpec, expand: impl Fn(&str) -> PathBuf) -> Vec<Account> {
    let mut found = Vec::new();
    for pattern in spec.paths() {
        let Some((parent, rest)) = pattern.split_once('*') else {
            let dir = expand(pattern);
            if dir.is_dir() {
                found.push(dir);
            }
            continue;
        };
        let parent = expand(parent);
        let rest = rest.trim_start_matches(['/', '\\']);
        let Ok(entries) = std::fs::read_dir(&parent) else { continue };
        let mut dirs: Vec<PathBuf> =
            entries.flatten().map(|e| e.path().join(rest)).filter(|dir| dir.is_dir()).collect();
        dirs.sort();
        found.extend(dirs);
    }
    found.into_iter().map(|dir| Account { dir: Some(dir), source: AccountSource::App(spec.name.clone()) }).collect()
}

/// What makes a command of an agent run as one of its accounts: the variables the user gave the agent in Settings, then
/// the account's, and the arguments right after the command. Only [`crate::Plugin::run_as`] makes one, and every command
/// line is completed with it, so none can leave a part out.
#[derive(Debug, Clone)]
pub struct RunAs {
    pub(crate) vars: Vec<(String, String)>,
    pub(crate) args: Vec<String>,
}

impl RunAs {
    /// Completes the arguments and the variables of a launch.
    pub fn launch(&self, args: &mut Vec<String>, env: &mut Vec<(String, String)>) {
        args.splice(0..0, self.args.iter().cloned());
        env.extend(self.vars.iter().cloned());
    }

    /// Completes a command that runs once.
    pub fn command(&self, mut command: OneShot) -> OneShot {
        command.argv.splice(1..1, self.args.iter().cloned());
        command.env.extend(self.vars.iter().cloned());
        command
    }
}

/// 在 Duolo 里添加的账号：`root` 下每个文件夹一个，按名字（添加的先后）排序。
pub(crate) fn own(root: &Path) -> Vec<Account> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    dirs.into_iter().map(|dir| Account { dir: Some(dir), source: AccountSource::Duolo }).collect()
}

/// Prepares a new account's folder: what `share` names (conversations and so on) links to the same in the default
/// folder `home`. A trailing slash declares a directory to create before the first session. Other missing paths
/// are left alone. Not on Windows, where links need a permission of their own.
pub(crate) fn prepare(dir: &Path, home: &Path, share: &[String]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    for name in share {
        share_path(dir, home, name)?;
    }
    #[cfg(not(unix))]
    let _ = (home, share);
    Ok(())
}

/// Add a missing link without changing an existing link or a directory the account has started using privately.
#[cfg(unix)]
pub(crate) fn share_path(dir: &Path, home: &Path, name: &str) -> std::io::Result<()> {
    let path = name.trim_end_matches('/');
    let (target, link) = (home.join(path), dir.join(path));
    if link.symlink_metadata().is_ok() {
        return Ok(());
    }
    if name.ends_with('/') {
        std::fs::create_dir_all(&target)?;
    } else if !target.exists() {
        return Ok(());
    }
    if let Some(parent) = link.parent().filter(|p| *p != dir) {
        std::fs::create_dir_all(parent)?;
    }
    std::os::unix::fs::symlink(target, link)
}

/// The folder holds something of `share` itself, rather than a link to the default account's: it wasn't there to link to
/// when the account was added, or links aren't made here. An empty folder is nothing.
pub(crate) fn keeps_private(dir: &Path, share: &[String]) -> bool {
    share.iter().any(|name| {
        let path = dir.join(name.trim_end_matches('/'));
        match path.symlink_metadata() {
            Ok(meta) if meta.is_dir() => std::fs::read_dir(&path).map_or(true, |mut entries| entries.next().is_some()),
            Ok(meta) => !meta.is_symlink(),
            Err(_) => false,
        }
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn finds_accounts_and_shares_history() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for id in ["b", "a"] {
            std::fs::create_dir_all(root.join("app/profiles").join(id).join("home")).unwrap();
        }
        std::fs::create_dir_all(root.join("app/profiles/broken")).unwrap();
        let spec = AppSpec {
            name: "App".into(),
            macos: vec!["{root}/app/profiles/*/home".into()],
            linux: vec!["{root}/app/profiles/*/home".into()],
            windows: Vec::new(),
        };
        let expand = |p: &str| PathBuf::from(p.replace("{root}", &root.display().to_string()));
        let found = imported(&spec, expand);
        let dirs: Vec<_> = found.iter().map(|a| a.dir.clone().unwrap()).collect();
        assert_eq!(dirs, [root.join("app/profiles/a/home"), root.join("app/profiles/b/home")]);
        assert_eq!(found[0].source, AccountSource::App("App".into()));

        let home = root.join("home");
        std::fs::create_dir_all(home.join("projects")).unwrap();
        let dir = root.join("own/1");
        std::fs::create_dir_all(home.join("app/chats")).unwrap();
        prepare(&dir, &home, &["projects".into(), "missing".into(), "app/chats".into()]).unwrap();
        assert_eq!(std::fs::read_link(dir.join("app/chats")).unwrap(), home.join("app/chats"));
        assert!(!dir.join("app").is_symlink(), "only what is shared in it");
        assert_eq!(std::fs::read_link(dir.join("projects")).unwrap(), home.join("projects"));
        assert!(!dir.join("missing").exists());
        // 再准备一次不出错。
        prepare(&dir, &home, &["projects".into()]).unwrap();
        let share = ["projects".to_string(), "missing/".into(), "notes.md".into()];
        std::fs::create_dir(dir.join("missing")).unwrap();
        assert!(!keeps_private(&dir, &share), "links, an empty folder and nothing");
        std::fs::write(dir.join("missing/session"), "x").unwrap();
        assert!(keeps_private(&dir, &share));
        assert!(keeps_private(&dir, &["missing/session".into()]));
        assert_eq!(own(&root.join("own")), [Account { dir: Some(dir), source: AccountSource::Duolo }]);
    }
}
