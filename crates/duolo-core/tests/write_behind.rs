//! In a program of its own: what records errors is set once a process.

use duolo_core::errors::{self, Program};
use duolo_core::Paths;

#[test]
fn a_failure_left_for_the_thread_is_saved_once_settled() {
    let temp = tempfile::tempdir().unwrap();
    let paths = Paths::at(temp.path());
    errors::install(&paths, Program::App);
    errors::write_behind();
    for name in ["update.install", "messages.save"] {
        errors::failure(name, "internal", Some("io.StorageFull"));
    }
    errors::settle();
    let pending = std::fs::read_dir(temp.path().join("reports/pending")).unwrap().count();
    assert_eq!(pending, 2);
    let log = std::fs::read_to_string(paths.logs().join(errors::FILE)).unwrap();
    assert_eq!(log.lines().count(), 2, "{log}");

    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for _ in 0..127 {
                    errors::failure("update.install", "internal", Some("io.StorageFull"));
                }
            });
        }
    });
    errors::settle();
    let reports = duolo_core::reports::Reports::new(&paths);
    let mut counts: Vec<_> = reports.due().iter().map(|r| r.count).collect();
    counts.sort();
    assert_eq!(counts, [1, 1 + 8 * 127]);
    assert_eq!(std::fs::read_to_string(paths.logs().join(errors::FILE)).unwrap().lines().count(), 2);

    errors::failure("update.install", "internal", Some("io.StorageFull"));
    errors::forget(&reports);
    errors::settle();
    assert!(reports.due().is_empty());
    errors::failure("update.install", "internal", Some("io.StorageFull"));
    errors::settle();
    assert_eq!(reports.due()[0].count, 1);

    errors::web_ui(errors::UiError {
        name: "secret".into(),
        source: errors::UiSource::Uncaught,
        frames: vec![
            errors::UiFrame { name: None, file: "secret/path.js".into(), line: 1, column: 2 },
            errors::UiFrame { name: Some("secret".into()), file: "index-abc.js".into(), line: 3, column: 4 },
        ],
        components: vec![],
    });
    errors::settle();
    let web = &reports.due()[0];
    assert_eq!(web.record.facts["host"], "web");
    let json = serde_json::to_string(web).unwrap();
    assert!(!json.contains("secret") && json.contains("index-abc.js"), "{json}");
}
