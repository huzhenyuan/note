use crate::workspace::{self, Result};
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

const DAY: u64 = 86_400_000;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct HistoryRetention {
    pub days: u32,
    pub latest: u32,
}

impl Default for HistoryRetention {
    fn default() -> Self {
        Self {
            days: 30,
            latest: 10,
        }
    }
}

impl HistoryRetention {
    /// 两个条件同时生效：天数窗口和条数上限取较小值，任一条件超出就删除。
    /// 某一项为 0 表示关闭该项限制。
    fn keep_count(self, within_days: usize, total: usize) -> usize {
        let by_days = if self.days == 0 { usize::MAX } else { within_days };
        let by_count = if self.latest == 0 { usize::MAX } else { self.latest as usize };
        by_days.min(by_count).min(total)
    }

    pub(crate) fn should_prune(self, dates: impl ExactSizeIterator<Item = u64>, now: u64) -> bool {
        let total = dates.len();
        if total == 0 {
            return false;
        }
        let cutoff = now.saturating_sub(u64::from(self.days) * DAY);
        let within = if self.days == 0 {
            total
        } else {
            dates.filter(|date| *date >= cutoff).count()
        };
        self.keep_count(within, total) < total
    }

    pub(crate) fn prune<T>(
        self,
        versions: &mut Vec<T>,
        now: u64,
        date: impl Fn(&T) -> u64,
    ) -> Vec<T> {
        versions.sort_by_key(|item| date(item));
        versions.reverse();
        let cutoff = now.saturating_sub(u64::from(self.days) * DAY);
        let within = if self.days == 0 {
            versions.len()
        } else {
            versions
                .iter()
                .take_while(|item| date(item) >= cutoff)
                .count()
        };
        let keep = self.keep_count(within, versions.len());
        let removed = versions.split_off(keep);
        versions.reverse();
        removed
    }

    pub fn load(home: &Path) -> Result<Self> {
        match fs::read(home.join("history-retention.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| format!("无法读取版本历史设置：{error}")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn store(self, home: &Path) -> Result<()> {
        fs::create_dir_all(home).map_err(|error| error.to_string())?;
        let bytes = serde_json::to_vec(&self).map_err(|error| error.to_string())?;
        workspace::atomic_write(&home.join("history-retention.json"), &bytes, true)
    }
}

#[derive(Default, Serialize)]
pub struct HistoryCleanup {
    pub removed: usize,
    pub deferred: usize,
    pub failures: usize,
}

impl HistoryCleanup {
    pub(crate) fn record(&mut self, result: Result<Option<usize>>) {
        match result {
            Ok(Some(removed)) => self.removed += removed,
            Ok(None) => self.deferred += 1,
            Err(_) => self.failures += 1,
        }
    }

    pub fn merge(&mut self, other: Self) {
        self.removed += other.removed;
        self.deferred += other.deferred;
        self.failures += other.failures;
    }
}

pub(crate) fn snapshot_date(id: &str) -> Option<u64> {
    let (date, suffix) = id.split_once('-')?;
    if suffix.is_empty()
        || !workspace::is_token(id)
        || !date.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    date.parse().ok()
}

pub(crate) fn clean_bucket(
    path: &Path,
    policy: HistoryRetention,
    now: u64,
    report: &mut HistoryCleanup,
) {
    if workspace::is_link(path) || !path.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(path) else {
        report.failures += 1;
        return;
    };
    let mut versions = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            report.failures += 1;
            continue;
        };
        if !entry.file_type().is_ok_and(|ty| ty.is_file()) || workspace::is_link(&entry.path()) {
            continue;
        }
        let name = entry.file_name();
        let Some(date) = name.to_str().and_then(snapshot_date) else {
            continue;
        };
        versions.push((entry.path(), date));
    }
    versions.sort_by(|a, b| a.0.cmp(&b.0));
    for (old, _) in policy.prune(&mut versions, now, |item| item.1) {
        match fs::remove_file(old) {
            Ok(()) => report.removed += 1,
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(_) => report.failures += 1,
        }
    }
}

fn for_buckets(
    root: &Path,
    report: &mut HistoryCleanup,
    mut visit: impl FnMut(&Path, &mut HistoryCleanup),
) {
    if workspace::is_link(root) {
        return;
    }
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return,
        Err(_) => {
            report.failures += 1;
            return;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            report.failures += 1;
            continue;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.len() == 16
            && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            && entry.file_type().is_ok_and(|ty| ty.is_dir())
            && !workspace::is_link(&entry.path())
        {
            visit(&entry.path(), report);
        }
    }
}

pub(crate) fn clean_history_dirs(
    root: &Path,
    policy: HistoryRetention,
    now: u64,
    report: &mut HistoryCleanup,
) {
    for_buckets(root, report, |path, report| {
        clean_bucket(path, policy, now, report)
    });
}

pub fn clean_standalone(home: &Path, policy: HistoryRetention) -> HistoryCleanup {
    let mut report = HistoryCleanup::default();
    let now = workspace::clock() as u64;
    for_buckets(
        &home.join("Standalone Markdown"),
        &mut report,
        |path, report| {
            clean_history_dirs(&path.join("history"), policy, now, report);
        },
    );
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_versions_inside_both_limits() {
        let now = 60 * DAY;
        let policy = HistoryRetention::default();
        let mut frequent = (0..=60).map(|day| day * DAY).collect::<Vec<_>>();
        assert_eq!(policy.prune(&mut frequent, now, |date| *date).len(), 51);
        assert_eq!(frequent.len(), 10);
        assert_eq!(frequent[0], 51 * DAY);
        assert_eq!(frequent[9], now);

        let mut expired = (0..10).map(|day| day * DAY).collect::<Vec<_>>();
        assert_eq!(policy.prune(&mut expired, now, |date| *date).len(), 10);
        assert!(expired.is_empty());

        let mut recent = vec![now - 3 * DAY, now - DAY, now];
        assert!(policy.prune(&mut recent, now, |date| *date).is_empty());
        assert_eq!(recent, vec![now - 3 * DAY, now - DAY, now]);
    }

    #[test]
    fn zero_turns_off_the_matching_limit() {
        let now = 60 * DAY;
        let mut dates = (0..=60).map(|day| day * DAY).collect::<Vec<_>>();
        HistoryRetention { days: 0, latest: 4 }.prune(&mut dates, now, |date| *date);
        assert_eq!(dates, vec![57 * DAY, 58 * DAY, 59 * DAY, now]);

        let mut dates = (0..=60).map(|day| day * DAY).collect::<Vec<_>>();
        HistoryRetention { days: 2, latest: 0 }.prune(&mut dates, now, |date| *date);
        assert_eq!(dates, vec![58 * DAY, 59 * DAY, now]);
    }

    #[test]
    fn startup_cleanup_only_removes_recognized_snapshot_files() {
        let temp = tempfile::tempdir().unwrap();
        let history = temp.path().join("history");
        let bucket = history.join("0123456789abcdef");
        fs::create_dir_all(&bucket).unwrap();
        let now = 70 * DAY;
        for date in (1..=12).map(|day| day * DAY).chain([now - DAY, now]) {
            fs::write(bucket.join(format!("{date}-snapshot")), b"history").unwrap();
        }
        fs::write(bucket.join("notes.txt"), b"keep").unwrap();
        let policy = HistoryRetention::default();
        let mut report = HistoryCleanup::default();
        clean_history_dirs(&history, policy, now, &mut report);
        assert_eq!(report.removed, 12);
        assert_eq!(report.failures, 0);
        assert_eq!(fs::read_dir(&bucket).unwrap().count(), 3);
        assert!(!bucket.join(format!("{}-snapshot", 5 * DAY)).exists());
        assert!(bucket.join(format!("{}-snapshot", now - DAY)).is_file());
        assert!(bucket.join("notes.txt").is_file());
        policy.store(temp.path()).unwrap();
        assert_eq!(HistoryRetention::load(temp.path()).unwrap(), policy);
    }
}
