//! Reads and saves a whole text file for the editor. What the user didn't change stays byte for byte: the encoding, the
//! byte order mark and each line's ending. A file that can't be written back like that isn't offered for editing
//! (`text_file` still shows it).

use std::borrow::Cow;
use std::io::{self, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::text_file::is_binary;

/// Larger files are only shown: the editor would hold several copies of them.
const MAX_EDIT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditText {
    /// Lines joined with `\n`, whatever the file uses.
    pub content: String,
    /// Names these exact bytes: saving with it finds out whether someone else changed the file since.
    pub version: String,
    /// How the file is written ([`Format`]), to make it like that again when it is gone by the time it is saved.
    pub format: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Saved {
    /// The file's version now.
    Done(String),
    /// The file is not the version the user edited; nothing was written.
    Changed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Encoding {
    Utf8 { mark: bool },
    Utf16Le,
    Utf16Be,
    Gb18030,
}

const UTF8_MARK: &[u8] = &[0xef, 0xbb, 0xbf];

impl Encoding {
    /// The text in `bytes`, when writing it back gives the same bytes.
    fn decode(bytes: &[u8]) -> Option<(Self, String)> {
        let (encoding, text) = if let Some(rest) = bytes.strip_prefix(UTF8_MARK) {
            (Self::Utf8 { mark: true }, std::str::from_utf8(rest).ok()?.to_string())
        } else if let Some(rest) = bytes.strip_prefix(&[0xff, 0xfe]) {
            (
                Self::Utf16Le,
                encoding_rs::UTF_16LE.decode_without_bom_handling_and_without_replacement(rest)?.into_owned(),
            )
        } else if let Some(rest) = bytes.strip_prefix(&[0xfe, 0xff]) {
            (
                Self::Utf16Be,
                encoding_rs::UTF_16BE.decode_without_bom_handling_and_without_replacement(rest)?.into_owned(),
            )
        } else if let Ok(text) = std::str::from_utf8(bytes) {
            (Self::Utf8 { mark: false }, text.to_string())
        } else {
            (
                Self::Gb18030,
                encoding_rs::GB18030.decode_without_bom_handling_and_without_replacement(bytes)?.into_owned(),
            )
        };
        (encoding.encode(&text)? == bytes).then_some((encoding, text))
    }

    /// `None`: the encoding has no way to write some character.
    fn encode(self, text: &str) -> Option<Cow<'_, [u8]>> {
        // `encoding_rs` only decodes UTF-16.
        let utf16 = |mark: [u8; 2], unit: fn(u16) -> [u8; 2]| {
            Some(Cow::Owned(mark.into_iter().chain(text.encode_utf16().flat_map(unit)).collect()))
        };
        match self {
            Self::Utf8 { mark: false } => Some(Cow::Borrowed(text.as_bytes())),
            Self::Utf8 { mark: true } => Some(Cow::Owned([UTF8_MARK, text.as_bytes()].concat())),
            Self::Utf16Le => utf16([0xff, 0xfe], u16::to_le_bytes),
            Self::Utf16Be => utf16([0xfe, 0xff], u16::to_be_bytes),
            Self::Gb18030 => {
                let (bytes, _, unmappable) = encoding_rs::GB18030.encode(text);
                (!unmappable).then_some(bytes)
            }
        }
    }
}

/// A file's encoding and its most common line ending, by name: `utf8-lf`, `utf16le-crlf`. The editor hands it back.
struct Format(Encoding, &'static str);

const ENCODINGS: [(&str, Encoding); 5] = [
    ("utf8", Encoding::Utf8 { mark: false }),
    ("utf8bom", Encoding::Utf8 { mark: true }),
    ("utf16le", Encoding::Utf16Le),
    ("utf16be", Encoding::Utf16Be),
    ("gb18030", Encoding::Gb18030),
];
const ENDINGS: [(&str, &str); 3] = [("lf", "\n"), ("crlf", "\r\n"), ("cr", "\r")];

impl Format {
    fn name(&self) -> String {
        let encoding = ENCODINGS.iter().find(|(_, e)| *e == self.0).map_or("", |(name, _)| name);
        let ending = ENDINGS.iter().find(|(_, e)| *e == self.1).map_or("", |(name, _)| name);
        format!("{encoding}-{ending}")
    }

    /// A new file's when there is no such name.
    fn named(name: Option<&str>) -> Self {
        let found = name.and_then(|name| name.split_once('-')).and_then(|(encoding, ending)| {
            let encoding = ENCODINGS.iter().find(|(name, _)| *name == encoding)?.1;
            Some(Self(encoding, ENDINGS.iter().find(|(name, _)| *name == ending)?.1))
        });
        found.unwrap_or(Self(Encoding::Utf8 { mark: false }, "\n"))
    }
}

/// The ending most of `lines` have; `\n` when they have none.
fn common_ending(lines: &[(&str, &str)]) -> &'static str {
    let count = |ending: &str| lines.iter().filter(|(_, e)| *e == ending).count();
    ENDINGS.iter().map(|(_, ending)| *ending).rev().max_by_key(|e| count(e)).unwrap_or("\n")
}

/// The lines of `text` with what ends each: `\r\n`, `\n` or `\r`, and nothing after the last.
fn lines(text: &str) -> Vec<(&str, &str)> {
    let mut lines = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find(['\r', '\n']) {
        let ending = if rest[at..].starts_with("\r\n") { 2 } else { 1 };
        lines.push((&rest[..at], &rest[at..at + ending]));
        rest = &rest[at + ending..];
    }
    lines.push((rest, ""));
    lines
}

/// `content` (lines joined with `\n`) with the line endings of `original`. In a file that mixes them, the lines before
/// and after what changed keep their own; the changed ones get the most common.
fn with_endings(original: &str, content: &str) -> String {
    let old = lines(original);
    let common = common_ending(&old);
    if old.iter().filter(|(_, e)| *e == common).count() + 1 == old.len() {
        return if common == "\n" { content.to_string() } else { content.replace('\n', common) };
    }
    let new: Vec<&str> = content.split('\n').collect();
    let same = |(a, b): &(&(&str, &str), &&str)| a.0 == **b;
    let before = old.iter().zip(&new).take_while(same).count();
    let room = old.len().min(new.len()) - before;
    let after = old.iter().rev().zip(new.iter().rev()).take(room).take_while(same).count();
    let mut text = String::with_capacity(original.len().max(content.len()));
    for (i, line) in new.iter().enumerate() {
        text.push_str(line);
        if i + 1 == new.len() {
            break;
        }
        let kept = if i < before {
            old[i].1
        } else if i >= new.len() - after {
            old[i + old.len() - new.len()].1
        } else {
            ""
        };
        text.push_str(if kept.is_empty() { common } else { kept });
    }
    text
}

fn version(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// The whole file to edit; `None` when it is not text, too large, or could not be saved back unchanged.
pub fn read_edit(path: &Path) -> io::Result<Option<EditText>> {
    // Before opening: opening a named pipe waits for a writer.
    let meta = path.metadata()?;
    if !meta.is_file() || meta.len() > MAX_EDIT_BYTES || !duolo_core::store::is_writable(path) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    // The file can grow while it is read.
    std::fs::File::open(path)?.take(MAX_EDIT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_EDIT_BYTES || is_binary(&bytes[..bytes.len().min(8192)]) {
        return Ok(None);
    }
    Ok(Encoding::decode(&bytes).map(|(encoding, text)| {
        let lines = lines(&text);
        let content = lines.iter().map(|(line, _)| *line).collect::<Vec<_>>().join("\n");
        EditText { content, version: version(&bytes), format: Format(encoding, common_ending(&lines)).name() }
    }))
}

/// Saves `content` (lines joined with `\n`). `known` is the version the user edited, empty when there was no
/// file; `None` writes over whatever is there now. A file that isn't there is made in `format`, the one it had.
/// `path` is the file itself, not a link to it.
pub fn save_edit(path: &Path, content: &str, known: Option<&str>, format: Option<&str>) -> anyhow::Result<Saved> {
    let current = match std::fs::read(path) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    if known.is_some_and(|known| known != current.as_deref().map(version).unwrap_or_default()) {
        return Ok(Saved::Changed);
    }
    let (encoding, text) = match current.as_deref().and_then(Encoding::decode) {
        Some((encoding, original)) => (encoding, with_endings(&original, content)),
        None => {
            let Format(encoding, ending) = Format::named(format);
            (encoding, content.replace('\n', ending))
        }
    };
    let bytes =
        encoding.encode(&text).ok_or_else(|| anyhow::anyhow!("a character the file's encoding doesn't have"))?;
    // Saved by itself as the user types: not written again, so nothing watching the file starts for it.
    if current.as_deref() != Some(&*bytes) {
        duolo_core::store::replace_document(path, &bytes)?;
    }
    Ok(Saved::Done(version(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(bytes: &[u8]) -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.txt");
        std::fs::write(&path, bytes).unwrap();
        (dir, path)
    }

    #[test]
    fn saving_changes_only_what_was_edited() {
        let utf16 = |unit: fn(u16) -> [u8; 2], text: &str| -> Vec<u8> {
            format!("\u{feff}{text}").encode_utf16().flat_map(unit).collect()
        };
        let gbk = |text: &str| encoding_rs::GB18030.encode(text).0.into_owned();
        for (before, after) in [
            (b"one\ntwo\n".to_vec(), b"one\n2\n".to_vec()),
            (b"one\ntwo".to_vec(), b"one\n2".to_vec()),
            (b"one\r\ntwo\r\n\r\n".to_vec(), b"one\r\n2\r\n\r\n".to_vec()),
            (b"\xef\xbb\xbfone\r\ntwo".to_vec(), b"\xef\xbb\xbfone\r\n2".to_vec()),
            (utf16(u16::to_le_bytes, "樱\r\ntwo\r\n"), utf16(u16::to_le_bytes, "樱\r\n2\r\n")),
            (utf16(u16::to_be_bytes, "樱\ntwo"), utf16(u16::to_be_bytes, "樱\n2")),
            (gbk("// 中文注释\r\ntwo"), gbk("// 中文注释\r\n2")),
            // Mixed: every other line keeps its own ending.
            (b"a\r\nb\nc\rtwo\nd\r\ne\n".to_vec(), b"a\r\nb\nc\r2\nd\r\ne\n".to_vec()),
        ] {
            let (_dir, path) = file(&before);
            let text = read_edit(&path).unwrap().unwrap();
            assert!(!text.content.contains('\r'));
            // As it is: nothing changes at all.
            assert_eq!(
                save_edit(&path, &text.content, Some(&text.version), None).unwrap(),
                Saved::Done(text.version.clone())
            );
            assert_eq!(std::fs::read(&path).unwrap(), before);
            let edited = text.content.replace("two", "2");
            let Saved::Done(version) = save_edit(&path, &edited, Some(&text.version), None).unwrap() else { panic!() };
            assert_eq!(std::fs::read(&path).unwrap(), after);
            assert_eq!(read_edit(&path).unwrap().unwrap(), EditText { content: edited, version, format: text.format });
        }
    }

    #[test]
    fn lines_added_and_removed_in_a_mixed_file_leave_the_others_alone() {
        let original = "a\r\nb\nc\r\nd\r\n";
        for (content, saved) in [
            ("a\nnew\nb\nc\nd\n", "a\r\nnew\r\nb\nc\r\nd\r\n"),
            ("a\nc\nd\n", "a\r\nc\r\nd\r\n"),
            ("a\nb\nc\nd\nend", "a\r\nb\nc\r\nd\r\nend"),
            ("", ""),
        ] {
            assert_eq!(with_endings(original, content), saved);
        }
    }

    #[test]
    fn what_cannot_be_written_back_is_not_edited() {
        for bytes in [&b"caf\xe9 ok"[..], &[0, 1, 2, 3], b"%PDF-1.7", &[0xff, 0xfe, 0x41]] {
            let (_dir, path) = file(bytes);
            assert_eq!(read_edit(&path).unwrap(), None, "{bytes:?}");
        }
        let (dir, path) = file(b"x");
        assert_eq!(read_edit(dir.path()).unwrap(), None, "a folder");
        std::fs::File::options().write(true).open(&path).unwrap().set_len(MAX_EDIT_BYTES + 1).unwrap();
        assert_eq!(read_edit(&path).unwrap(), None);
    }

    #[test]
    fn a_file_changed_by_someone_else_is_not_overwritten_unless_asked() {
        let (_dir, path) = file(b"mine\r\n");
        let opened = read_edit(&path).unwrap().unwrap();
        std::fs::write(&path, "theirs\r\n").unwrap();
        assert_eq!(save_edit(&path, "edited\n", Some(&opened.version), None).unwrap(), Saved::Changed);
        assert_eq!(std::fs::read(&path).unwrap(), b"theirs\r\n");
        assert!(matches!(save_edit(&path, "edited\n", None, None).unwrap(), Saved::Done(_)));
        assert_eq!(std::fs::read(&path).unwrap(), b"edited\r\n");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(save_edit(&path, "edited\n", Some(&opened.version), None).unwrap(), Saved::Changed);
        assert!(!path.exists());
        save_edit(&path, "again\n", None, None).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"again\n");
    }

    #[test]
    fn a_file_that_is_gone_is_made_again_as_it_was() {
        let utf16: Vec<u8> = "\u{feff}樱\r\ntwo\r\n".encode_utf16().flat_map(u16::to_le_bytes).collect();
        let gbk = encoding_rs::GB18030.encode("中文\r\ntwo\r\n").0.into_owned();
        for before in [b"one\r\ntwo\r\n".to_vec(), b"\xef\xbb\xbfone\ntwo\n".to_vec(), b"a\rb\r".to_vec(), utf16, gbk] {
            let (_dir, path) = file(&before);
            let opened = read_edit(&path).unwrap().unwrap();
            std::fs::remove_file(&path).unwrap();
            let saved = save_edit(&path, &opened.content, Some(""), Some(&opened.format)).unwrap();
            assert_eq!((saved, std::fs::read(&path).unwrap()), (Saved::Done(opened.version), before));
        }
        // Not a name it gave: as a new file.
        let (_dir, path) = file(b"x");
        std::fs::remove_file(&path).unwrap();
        save_edit(&path, "a\n", None, Some("ebcdic-nel")).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"a\n");
    }

    #[cfg(unix)]
    #[test]
    fn a_script_stays_executable_and_a_read_only_file_is_left_alone() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, path) = file(b"echo 1\n");
        let mode = |mode| std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        mode(0o755);
        save_edit(&path, "echo 2\n", None, None).unwrap();
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o755);
        // The other name of a hard link sees the change too.
        let other = dir.path().join("other");
        std::fs::hard_link(&path, &other).unwrap();
        save_edit(&path, "echo 3\n", None, None).unwrap();
        assert_eq!(std::fs::read(&other).unwrap(), b"echo 3\n");
        mode(0o444);
        assert_eq!(read_edit(&path).unwrap(), None);
        assert!(save_edit(&path, "echo 4\n", None, None).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"echo 3\n");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2, "nothing left behind");
    }
}
