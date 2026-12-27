//! The folder a terminal's program is in now.

use std::path::PathBuf;

/// Fallback for local shells that do not report directory changes via OSC.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
pub fn terminal_directory(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let pid = i32::try_from(pid).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = i32::try_from(std::mem::size_of_val(&info)).ok()?;
    // SAFETY: The allocated structure matches the selected flavor and buffer length.
    let written = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, info.as_mut_ptr().cast(), size) };
    if written != size {
        return None;
    }
    // SAFETY: proc_pidinfo filled the complete fixed-size record.
    let path = unsafe { info.assume_init() }.pvi_cdir.vip_path;
    let bytes: Vec<_> = path.into_iter().flatten().take_while(|&c| c != 0).map(|c| c.to_ne_bytes()[0]).collect();
    let path = PathBuf::from(std::ffi::OsStr::from_bytes(&bytes));
    path.is_absolute().then_some(path)
}

#[cfg(target_os = "linux")]
pub fn terminal_directory(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn terminal_directory(_: u32) -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn reads_a_live_process_directory() {
        let dir = super::terminal_directory(std::process::id()).unwrap();
        assert_eq!(dir.canonicalize().unwrap(), std::env::current_dir().unwrap().canonicalize().unwrap());
    }
}
