//! Folders only this user can get into, for the sockets of processes that outlive the app (`duolo serve --daemon`, the
//! holder of agents' terminals): whoever could put a socket there would stand in for them.

use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// Longer paths don't fit a socket address (104 bytes on macOS, 108 on Linux).
pub const SOCKET_PATH_MAX: usize = 100;

/// Makes `dir`, with the folders it is in, for this user alone.
pub fn private_dir(dir: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

/// A private folder where others may write too: someone else's of that name would let them stand in for the daemon, and
/// a link of theirs would have the permissions of what it leads to changed.
pub fn own_dir(dir: &Path, user: u32) -> io::Result<()> {
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Err(err) if err.kind() != io::ErrorKind::AlreadyExists => return Err(err),
        _ => {}
    }
    // Of the link itself, if it is one.
    let found = dir.symlink_metadata()?;
    if !found.is_dir() || found.uid() != user {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("{} isn't ours", dir.display())));
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

/// This user's folder for the sockets of folders whose own path is too long for a socket address. `dir` is one of
/// this user's.
pub fn short_dir(dir: &Path) -> io::Result<PathBuf> {
    let user = dir.metadata()?.uid();
    let short = std::env::temp_dir().join(format!("duolo-{user}"));
    let short = if short.as_os_str().len() > 60 { PathBuf::from(format!("/tmp/duolo-{user}")) } else { short };
    own_dir(&short, user)?;
    Ok(short)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `/tmp` is everyone's: a link left there under our name mustn't have us change the folder it leads to.
    #[test]
    fn a_link_in_place_of_the_folder_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (theirs, link) = (dir.path().join("theirs"), dir.path().join("duolo-0"));
        std::fs::create_dir(&theirs).unwrap();
        std::fs::set_permissions(&theirs, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&theirs, &link).unwrap();
        let user = dir.path().metadata().unwrap().uid();
        assert!(own_dir(&link, user).is_err());
        assert_eq!(theirs.metadata().unwrap().permissions().mode() & 0o777, 0o755);
        assert!(own_dir(&dir.path().join("ours"), user).is_ok());
        assert!(own_dir(&dir.path().join("ours"), user + 1).is_err());
    }
}
