//! A file lock that is let go of the moment its holder is dropped.

use std::fs::File;

/// A file this process has locked. Closing the file isn't enough to let go: a program being started elsewhere in this
/// process holds a copy of it from its fork until its exec, and the lock lasts as long as any copy is open. Unlocking
/// ends it for all of them.
#[derive(Debug)]
pub struct FileLock(File);

impl FileLock {
    /// Takes over `file`, which the caller has just locked.
    pub fn held(file: File) -> Self {
        Self(file)
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        // Where there are no locks there is nothing to let go of.
        let _ = self.0.unlock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropping_it_lets_go_though_a_copy_of_the_file_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("lock");
        let file = File::create(&path).unwrap();
        file.try_lock().unwrap();
        // As a program being started has it.
        let _copy = file.try_clone().unwrap();
        let held = FileLock::held(file);
        let other = File::options().write(true).open(&path).unwrap();
        assert!(other.try_lock().is_err());
        drop(held);
        assert!(other.try_lock().is_ok());
    }
}
