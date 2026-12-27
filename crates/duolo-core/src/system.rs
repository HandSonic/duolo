//! The version of the operating system, for error reports (docs/error-reporting.md).

use std::sync::OnceLock;

/// `15.2` on macOS, `10.0.26100` on Windows, `ubuntu 22.04` on Linux; `None` where it can't be told. Read once, without
/// starting anything.
pub fn version() -> Option<&'static str> {
    static VERSION: OnceLock<Option<String>> = OnceLock::new();
    VERSION.get_or_init(read).as_deref()
}

#[cfg(target_os = "macos")]
fn read() -> Option<String> {
    product_version(&std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist").ok()?)
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn read() -> Option<String> {
    use windows_sys::Wdk::System::SystemServices::RtlGetVersion;
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
    // SAFETY: plain data, for which zero is a value; the call fills it in and needs only its size set.
    let (status, info) = unsafe {
        let mut info: OSVERSIONINFOW = std::mem::zeroed();
        info.dwOSVersionInfoSize = size_of::<OSVERSIONINFOW>() as u32;
        (RtlGetVersion(&mut info), info)
    };
    (status == 0).then(|| format!("{}.{}.{}", info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber))
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read() -> Option<String> {
    let text = std::fs::read_to_string("/etc/os-release").or_else(|_| std::fs::read_to_string("/usr/lib/os-release"));
    distribution(&text.ok()?)
}

/// Out of macOS' `SystemVersion.plist`.
#[cfg(any(target_os = "macos", test))]
fn product_version(plist: &str) -> Option<String> {
    let (_, rest) = plist.split_once("<key>ProductVersion</key>")?;
    let (version, _) = rest.split_once("<string>")?.1.split_once("</string>")?;
    is_number(version).then(|| version.into())
}

/// The distribution's ID and version out of `os-release`. Only as the server takes them: whoever builds a system of
/// their own can write anything there.
#[cfg(any(not(any(target_os = "macos", windows)), test))]
fn distribution(os_release: &str) -> Option<String> {
    let value = |key: &str| {
        let line = os_release.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix('='))?;
        Some(line.trim().trim_matches(['"', '\'']))
    };
    let id = value("ID").filter(|id| {
        id.len() <= 30
            && id.starts_with(|c: char| c.is_ascii_lowercase())
            && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(c))
    })?;
    // Distributions without releases have no version.
    Some(match value("VERSION_ID").filter(|version| is_number(version)) {
        Some(version) => format!("{id} {version}"),
        None => id.into(),
    })
}

#[cfg(any(not(windows), test))]
fn is_number(version: &str) -> bool {
    version.len() <= 20
        && version.starts_with(|c: char| c.is_ascii_digit())
        && version.chars().all(|c| c.is_ascii_digit() || c == '.')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_this_system() {
        let version = version().unwrap();
        assert!(version.contains(|c: char| c.is_ascii_alphanumeric()), "{version}");
    }

    #[test]
    fn reads_the_systems_files() {
        let plist =
            "<dict>\n<key>ProductName</key>\n<string>macOS</string>\n<key>ProductVersion</key>\n<string>15.2</string>";
        assert_eq!(product_version(plist).as_deref(), Some("15.2"));
        assert_eq!(product_version("<dict></dict>"), None);

        let of = |text: &str| distribution(text);
        assert_eq!(
            of("NAME=\"Ubuntu\"\nVERSION_ID=\"22.04\"\nID=ubuntu\nID_LIKE=debian\n").as_deref(),
            Some("ubuntu 22.04")
        );
        assert_eq!(of("ID=arch\nBUILD_ID=rolling\n").as_deref(), Some("arch"));
        assert_eq!(of("ID=\"Anna's laptop\"\nVERSION_ID=1\n"), None);
        assert_eq!(of("ID=debian\nVERSION_ID=\"built by Anna\"\n").as_deref(), Some("debian"));
        assert_eq!(of(""), None);
    }
}
