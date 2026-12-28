//! Where the page's files are: next to the program, or downloaded for this build. They aren't part of the `duolo`
//! command, which desktops also put on servers and WSL distros that never serve a browser.

use std::path::{Path, PathBuf};

use duolo_core::Paths;

use crate::Res;

/// The folder with the page of this build, if it is here already.
pub fn find(paths: &Paths) -> Option<PathBuf> {
    let given = std::env::var_os("DUOLO_WEB_ROOT").map(PathBuf::from);
    let beside = std::env::current_exe().ok().and_then(|exe| Some(exe.canonicalize().ok()?.parent()?.join("web")));
    let own = folder(paths);
    let places = given.into_iter().chain(beside).chain([own]);
    places.into_iter().find(|dir| of_this_build(dir))
}

fn folder(paths: &Paths) -> PathBuf {
    paths.root().join("web").join(crate::rpc::build())
}

/// The build writes which one it is of: a page of another would ask for things this one doesn't know.
fn of_this_build(dir: &Path) -> bool {
    dir.join("index.html").is_file()
        && std::fs::read_to_string(dir.join("build.txt")).is_ok_and(|build| build.trim() == crate::rpc::build())
}

/// Downloads the page of this build and unpacks it into the data folder.
pub fn download(paths: &Paths) -> Res<PathBuf> {
    let build = crate::rpc::build();
    let archive =
        crate::wsl::download_release(&duolo_plugin_host::node::HttpFetch, build, &format!("duolo-web-{build}.tar.gz"))?;
    unpack(&archive, &folder(paths))
}

fn unpack(archive: &[u8], dir: &Path) -> Res<PathBuf> {
    let parent = dir.parent().unwrap_or(dir);
    std::fs::create_dir_all(parent)?;
    let fresh = parent.join(format!(".new-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&fresh);
    std::fs::create_dir(&fresh)?;
    let file = fresh.join("page.tar.gz");
    let unpacked = std::fs::write(&file, archive).and_then(|()| {
        let mut tar = duolo_core::process::command("tar");
        tar.arg("-xzf").arg(&file).arg("-C").arg(&fresh).stdin(std::process::Stdio::null());
        let output = duolo_core::process::output_tree_within(&mut tar, std::time::Duration::from_secs(60))?;
        if !output.status.success() {
            return Err(std::io::Error::other(String::from_utf8_lossy(&output.stderr).trim().to_string()));
        }
        std::fs::remove_file(&file)?;
        if !of_this_build(&fresh) {
            return Err(std::io::Error::other("the archive isn't this build's page"));
        }
        // Older builds' pages: nobody asks for them any more.
        for old in std::fs::read_dir(parent)?.flatten().filter(|old| old.path() != fresh) {
            let _ = std::fs::remove_dir_all(old.path());
        }
        std::fs::rename(&fresh, dir)
    });
    if unpacked.is_err() {
        let _ = std::fs::remove_dir_all(&fresh);
    }
    unpacked?;
    Ok(dir.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_of_another_build_is_not_used() {
        let dir = tempfile::tempdir().unwrap();
        let make = |build: &str| {
            let page = dir.path().join("page");
            std::fs::create_dir_all(page.join("assets")).unwrap();
            std::fs::write(page.join("index.html"), "<html>").unwrap();
            std::fs::write(page.join("build.txt"), build).unwrap();
            let archive = dir.path().join("page.tar.gz");
            let done =
                std::process::Command::new("tar").arg("-czf").arg(&archive).arg("-C").arg(&page).arg(".").status();
            assert!(done.unwrap().success());
            std::fs::read(archive).unwrap()
        };
        let to = dir.path().join("data/web/this");
        std::fs::create_dir_all(dir.path().join("data/web/older")).unwrap();
        assert!(unpack(&make("0.0.0-other"), &to).is_err());
        assert!(!to.exists() && dir.path().join("data/web/older").exists());
        assert_eq!(unpack(&make(crate::rpc::build()), &to).unwrap(), to);
        assert!(of_this_build(&to) && !dir.path().join("data/web/older").exists());
        assert!(unpack(b"not an archive", &to).is_err());
        assert!(of_this_build(&to));
    }
}
