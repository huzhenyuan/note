//! 数据库文件的物理层：SQLite 表 ⇄ `Book/Sheet/Field/Record`。
//!
//! - 每张用户表是独立物理表，业务列之外固定带 7 个系统列（id/_order/_created_at/...）
//! - 表、字段与表的显示设置存在 `_tables`/`_fields`/`_meta`；`_views` 只在读旧库时用来迁移，保存后整表删除
//! - 写入按结构快照对比（`apply_sheet`）：建表、加列、迁移一次算清，不做就地猜测式 UPDATE
use crate::workspace::{stamp, Result};
use rusqlite::{
    params, params_from_iter,
    types::{Value as Sql, ValueRef},
    Connection, OpenFlags, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    time::Duration,
};

const SYSTEM: &[&str] = &[
    "id",
    "_order",
    "_created_at",
    "_updated_at",
    "_created_by",
    "_updated_by",
    "_auto",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Book {
    pub sheets: Vec<Sheet>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Sheet {
    pub id: u64,
    pub name: String,
    pub fields: Vec<Field>,
    pub records: Vec<Record>,
    #[serde(default)]
    pub config: Value,
    #[serde(default)]
    pub next_auto: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Field {
    pub id: u64,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub options: Value,
    #[serde(default)]
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub id: u64,
    #[serde(default)]
    pub auto: u64,
    #[serde(default)]
    pub created: String,
    #[serde(default)]
    pub updated: String,
    #[serde(default)]
    pub values: BTreeMap<u64, Value>,
}

fn error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn revision(path: &Path, main: &[u8]) -> Result<String> {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    match std::fs::read(wal) {
        Ok(bytes) if !bytes.is_empty() => Ok(format!("{}:{}", stamp(main), stamp(&bytes))),
        Ok(_) => Ok(stamp(main)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(stamp(main)),
        Err(err) => Err(error(err)),
    }
}

pub(crate) fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn from_json(text: Option<String>) -> Value {
    text.and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

fn exists(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 COLLATE NOCASE)",
        [name],
        |row| row.get(0),
    )
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table, column],
        |row| row.get(0),
    )
}

fn ensure_config_column(conn: &Connection) -> rusqlite::Result<()> {
    if column_exists(conn, "_tables", "config")? {
        return Ok(());
    }
    conn.execute_batch("ALTER TABLE _tables ADD COLUMN config TEXT")
}

fn legacy_view_config(conn: &Connection, table_id: u64) -> rusqlite::Result<Option<Value>> {
    if !exists(conn, "_views")? {
        return Ok(None);
    }
    let mut stmt = conn.prepare("SELECT config FROM _views WHERE table_id=?1 ORDER BY position,id LIMIT 1")?;
    let mut rows = stmt.query([table_id])?;
    Ok(rows.next()?.map(|row| from_json(row.get::<_, Option<String>>(0).ok().flatten())))
}

pub(crate) fn metadata_table(
    conn: &Connection,
    current: &str,
    legacy_pattern: &str,
) -> rusqlite::Result<Option<String>> {
    if exists(conn, current)? {
        return Ok(Some(current.into()));
    }
    conn.query_row(
        "SELECT CASE WHEN count(*) = 1 THEN min(name) END
         FROM sqlite_schema WHERE type = 'table' AND name GLOB ?1",
        [legacy_pattern],
        |row| row.get(0),
    )
}

pub(crate) fn rename_metadata_table(
    conn: &Connection,
    current: &str,
    legacy_pattern: &str,
) -> rusqlite::Result<()> {
    if let Some(name) = metadata_table(conn, current, legacy_pattern)? {
        if name != current {
            conn.execute_batch(&format!("ALTER TABLE {} RENAME TO {}", quote(&name), quote(current)))?;
        }
    }
    Ok(())
}

fn columns(conn: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT name FROM pragma_table_info(?1)")?;
    let rows = stmt.query_map([table], |row| row.get(0))?;
    rows.collect()
}

pub fn read(path: &Path) -> Result<Option<String>> {
    let conn =
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(error)?;
    conn.busy_timeout(Duration::from_secs(2)).map_err(error)?;
    conn.execute_batch("BEGIN").map_err(error)?;
    read_connection(&conn)
}

pub(crate) fn read_connection(conn: &Connection) -> Result<Option<String>> {
    read_book(conn).map(|book| {
        book.map(|book| serde_json::to_string(&book).map_err(error))
            .transpose()
    })?
}

fn read_book(conn: &Connection) -> Result<Option<Book>> {
    if !exists(conn, "_tables").map_err(error)? {
        return Ok(None);
    }
    let legacy = exists(conn, "_views").map_err(error)?;
    let stored = if column_exists(conn, "_tables", "config").map_err(error)? {
        "coalesce(config,'{}')"
    } else {
        "'{}'"
    };
    let mut stmt = conn
        .prepare(&format!(
            "SELECT id, name, coalesce(next_auto,0), {stored} FROM _tables ORDER BY position,id"
        ))
        .map_err(error)?;
    let sheets = stmt
        .query_map([], |row| {
            Ok(Sheet {
                id: row.get(0)?,
                name: row.get(1)?,
                next_auto: row.get(2)?,
                config: from_json(row.get(3)?),
                records: Vec::new(),
                fields: Vec::new(),
            })
        })
        .map_err(error)?;
    let mut book = Book { sheets: Vec::new() };
    for sheet in sheets {
        let mut sheet = sheet.map_err(error)?;
        if !exists(conn, &sheet.name).map_err(error)? {
            continue;
        }
        if legacy && sheet.config.as_object().is_none_or(|map| map.is_empty()) {
            if let Some(config) = legacy_view_config(conn, sheet.id).map_err(error)? {
                if config.as_object().is_some_and(|map| !map.is_empty()) {
                    sheet.config = config;
                }
            }
        }
        let columns = columns(conn, &sheet.name).map_err(error)?;
        let mut fields=conn.prepare("SELECT id,name,type,options,description FROM _fields WHERE table_id=?1 ORDER BY position,id").map_err(error)?;
        sheet.fields = fields
            .query_map([sheet.id], |row| {
                Ok(Field {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    kind: row.get(2)?,
                    options: from_json(row.get(3)?),
                    description: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                })
            })
            .map_err(error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(error)?;
        let available = |name: &str| {
            if columns.iter().any(|col| col.eq_ignore_ascii_case(name)) {
                quote(name)
            } else {
                "NULL".into()
            }
        };
        let projection = ["id", "_created_at", "_updated_at", "_auto"]
            .into_iter()
            .map(available)
            .chain(sheet.fields.iter().map(|field| available(&field.name)))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT {projection} FROM {} ORDER BY {} COLLATE BINARY, {}",
            quote(&sheet.name),
            available("_order"),
            available("id")
        );
        let mut rows = conn.prepare(&sql).map_err(error)?;
        let records = rows
            .query_map([], |row| {
                let mut values = BTreeMap::new();
                for (index, field) in sheet.fields.iter().enumerate() {
                    let raw = row.get_ref(index + 4)?;
                    let val = read_value(raw, &field.kind);
                    if !val.is_null() {
                        values.insert(field.id, val);
                    }
                }
                Ok(Record {
                    id: row.get::<_, Option<u64>>(0)?.unwrap_or(0),
                    created: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    updated: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    auto: row.get::<_, Option<u64>>(3)?.unwrap_or(0),
                    values,
                })
            })
            .map_err(error)?;
        sheet.records = records
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(error)?;
        if sheet.records.iter().any(|row| row.id == 0) {
            return Err(format!(
                "{} 中存在缺少 ID 的记录，请先在 Note 中保存该表。",
                sheet.name
            ));
        }
        book.sheets.push(sheet);
    }
    if book.sheets.is_empty() {
        return Err("这个 Note 数据库没有可打开的数据表。".into());
    }
    Ok(Some(book))
}

fn is_array(kind: &str) -> bool {
    matches!(kind, "multi_select" | "person" | "attachment" | "link")
}

fn read_value(value: ValueRef<'_>, kind: &str) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) if kind == "checkbox" => Value::from(n != 0),
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(n) => Value::from(n),
        ValueRef::Text(text) => {
            let text = String::from_utf8_lossy(text);
            if is_array(kind) {
                if let Ok(value @ Value::Array(_)) = serde_json::from_str(&text) {
                    return value;
                }
                if !text.is_empty() && matches!(kind, "multi_select" | "person") {
                    return Value::Array(vec![Value::String(text.into_owned())]);
                }
            }
            Value::String(text.into_owned())
        }
        ValueRef::Blob(_) => Value::Null,
    }
}

fn sql_value(value: Option<&Value>) -> Sql {
    match value {
        None | Some(Value::Null) => Sql::Null,
        Some(Value::String(s)) => Sql::Text(s.to_owned()),
        Some(Value::Bool(b)) => Sql::Integer(i64::from(*b)),
        Some(Value::Number(n)) => n
            .as_i64()
            .map_or_else(|| n.as_f64().map_or(Sql::Null, Sql::Real), Sql::Integer),
        Some(value) => Sql::Text(value.to_string()),
    }
}

fn valid_identifier(value: &str, field: bool) -> bool {
    let lower = value.to_ascii_lowercase();
    !value.trim().is_empty()
        && !value.contains('\0')
        && !lower.starts_with('_')
        && !lower.starts_with("sqlite_")
        && (!field || !lower.eq("id") && !matches!(lower.as_str(), "rowid" | "oid"))
}

fn validate(book: &Book) -> Result<()> {
    let names = book
        .sheets
        .iter()
        .map(|t| t.name.to_lowercase())
        .collect::<HashSet<_>>();
    if book.sheets.is_empty() || names.len() != book.sheets.len() {
        return Err("数据表名称为空或重复。".into());
    }
    let mut all_ids = HashSet::new();
    for sheet in &book.sheets {
        let fields = sheet
            .fields
            .iter()
            .map(|field| field.name.to_lowercase())
            .collect::<HashSet<_>>();
        let ids = std::iter::once(sheet.id)
            .chain(sheet.fields.iter().map(|field| field.id));
        if !valid_identifier(&sheet.name, false)
            || sheet.fields.is_empty()
            || fields.len() != sheet.fields.len()
            || sheet
                .fields
                .iter()
                .any(|field| !valid_identifier(&field.name, true))
            || ids
                .into_iter()
                .any(|id| id == 0 || id >= 1 << 53 || !all_ids.insert(id))
        {
            return Err(format!("数据表「{}」的字段名或 ID 无效。", sheet.name));
        }
        let mut records = HashSet::new();
        if sheet
            .records
            .iter()
            .any(|row| row.id == 0 || row.id >= 1 << 53 || !records.insert(row.id))
        {
            return Err(format!("数据表「{}」的记录 ID 重复或无效。", sheet.name));
        }
    }
    Ok(())
}

pub fn write(path: &Path, book: &Book, expected: Option<&str>) -> Result<()> {
    let mut conn = Connection::open(path).map_err(error)?;
    conn.busy_timeout(Duration::from_secs(2)).map_err(error)?;
    write_connection(&mut conn, book, || {
        if let Some(expected) = expected {
            if revision(path, &std::fs::read(path).map_err(error)?)? != expected {
                return Err("保存期间数据库发生了变化。".into());
            }
        }
        Ok(())
    })
}

pub(crate) fn write_connection(conn: &mut Connection, book: &Book, check: impl FnOnce() -> Result<()>) -> Result<()> {
    validate(book)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(error)?;
    check()?;
    let previous = read_book(&tx)?;
    rename_metadata_table(&tx, "_note_tauri_tables", "_*_tauri_tables").map_err(error)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS _tables (id INTEGER PRIMARY KEY,name TEXT,position INTEGER,next_auto INTEGER,config TEXT);
         CREATE TABLE IF NOT EXISTS _fields (id INTEGER PRIMARY KEY,table_id INTEGER,table_name TEXT,name TEXT,position INTEGER,type TEXT,options TEXT,description TEXT);
         CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY,value TEXT);
         CREATE TABLE IF NOT EXISTS _note_tauri_tables (id INTEGER PRIMARY KEY);
         INSERT OR IGNORE INTO _meta VALUES ('format','2');
         INSERT OR IGNORE INTO _meta VALUES ('app','Note');"
    ).map_err(error)?;
    ensure_config_column(&tx).map_err(error)?;
    if let Some(previous) = previous.as_ref() {
        for removed in previous
            .sheets
            .iter()
            .filter(|sheet| !book.sheets.iter().any(|next| next.id == sheet.id))
        {
            if tx
                .execute("DELETE FROM _note_tauri_tables WHERE id=?1", [removed.id])
                .map_err(error)?
                == 0
            {
                return Err("无法移除不由本程序创建的数据表。".into());
            }
            tx.execute_batch(&format!("DROP TABLE {}", quote(&removed.name)))
                .map_err(error)?;
            tx.execute("DELETE FROM _tables WHERE id=?1", [removed.id])
                .map_err(error)?;
            tx.execute("DELETE FROM _fields WHERE table_id=?1", [removed.id])
                .map_err(error)?;
        }
    }
    for (position, sheet) in book.sheets.iter().enumerate() {
        let old = previous
            .as_ref()
            .and_then(|book| book.sheets.iter().find(|t| t.id == sheet.id));
        if old == Some(sheet) {
            continue;
        }
        apply_sheet(&tx, sheet, old, position).map_err(error)?;
    }
    tx.execute_batch("DROP TABLE IF EXISTS _views").map_err(error)?;
    tx.commit().map_err(error)
}

fn apply_sheet(
    conn: &Connection,
    sheet: &Sheet,
    old: Option<&Sheet>,
    position: usize,
) -> rusqlite::Result<()> {
    let table = quote(&sheet.name);
    if let Some(old) = old {
        if old.name != sheet.name {
            conn.execute_batch(&format!(
                "ALTER TABLE {} RENAME TO {table}",
                quote(&old.name)
            ))?;
        }
        for field in &old.fields {
            match sheet.fields.iter().find(|item| item.id == field.id) {
                None => conn.execute_batch(&format!(
                    "ALTER TABLE {table} DROP COLUMN {}",
                    quote(&field.name)
                ))?,
                Some(updated) if updated.name != field.name => conn.execute_batch(&format!(
                    "ALTER TABLE {table} RENAME COLUMN {} TO {}",
                    quote(&field.name),
                    quote(&updated.name)
                ))?,
                _ => (),
            }
        }
    } else {
        conn.execute_batch(&format!("CREATE TABLE {table} (id INTEGER PRIMARY KEY,_order TEXT,_created_at TEXT,_updated_at TEXT,_created_by TEXT,_updated_by TEXT,_auto INTEGER)"))?;
        conn.execute("INSERT INTO _note_tauri_tables VALUES (?1)", [sheet.id])?;
    }
    let physical = columns(conn, &sheet.name)?;
    for field in &sheet.fields {
        if !physical
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&field.name))
        {
            let decl = match field.kind.as_str() {
                "number" | "progress" | "currency" => "NUMERIC",
                "rating" | "checkbox" | "auto_number" => "INTEGER",
                "formula" | "lookup" => "",
                _ => "TEXT",
            };
            conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {} {decl}",
                quote(&field.name)
            ))?;
        }
    }
    let present = physical.iter().map(String::as_str).collect::<HashSet<_>>();
    for col in SYSTEM.iter().skip(1).filter(|col| !present.contains(**col)) {
        let decl = if *col == "_auto" { "INTEGER" } else { "TEXT" };
        conn.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {} {decl}",
            quote(col)
        ))?;
    }

    let ids = sheet
        .records
        .iter()
        .map(|row| row.id)
        .collect::<HashSet<_>>();
    if let Some(old) = old {
        let mut delete = conn.prepare(&format!("DELETE FROM {table} WHERE id=?1"))?;
        for row in old.records.iter().filter(|row| !ids.contains(&row.id)) {
            delete.execute([row.id])?;
        }
    }
    let previous = old
        .into_iter()
        .flat_map(|old| old.records.iter().map(|r| (r.id, r)))
        .collect::<BTreeMap<_, _>>();
    let order_changed = old.is_none_or(|old| {
        !old.records
            .iter()
            .map(|r| r.id)
            .eq(sheet.records.iter().map(|r| r.id))
    });
    let schema_changed = old.is_none_or(|old| old.fields != sheet.fields);
    for (position, record) in sheet.records.iter().enumerate() {
        let before = previous.get(&record.id).copied();
        let order = format!("{position:014}");
        if before.is_none() {
            conn.execute(&format!("INSERT INTO {table} (id,_order,_created_at,_updated_at,_created_by,_updated_by,_auto) VALUES (?1,?2,?3,?4,'user','user',?5)"),
                params![record.id,order,record.created,record.updated,record.auto])?;
        } else if order_changed {
            conn.execute(
                &format!("UPDATE {table} SET _order=?1 WHERE id=?2"),
                params![order, record.id],
            )?;
        }
        if before == Some(record) && !schema_changed {
            continue;
        }
        let updates = sheet
            .fields
            .iter()
            .filter(|field| {
                before.is_none()
                    || schema_changed
                        && old.is_some_and(|old| !old.fields.iter().any(|f| f.id == field.id))
                    || before.and_then(|row| row.values.get(&field.id))
                        != record.values.get(&field.id)
            })
            .collect::<Vec<_>>();
        let assignments = updates
            .iter()
            .map(|field| format!("{}=?", quote(&field.name)))
            .chain(["_updated_at=?".into(), "_updated_by='user'".into()])
            .collect::<Vec<_>>()
            .join(",");
        let values = updates
            .iter()
            .map(|field| sql_value(record.values.get(&field.id)))
            .chain([
                Sql::Text(record.updated.clone()),
                Sql::Integer(record.id as i64),
            ]);
        conn.execute(
            &format!("UPDATE {table} SET {assignments} WHERE id=?"),
            params_from_iter(values),
        )?;
    }
    conn.execute("INSERT INTO _tables (id,name,position,next_auto,config) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET name=excluded.name,position=excluded.position,next_auto=excluded.next_auto,config=excluded.config",
        params![sheet.id,sheet.name,position,sheet.next_auto,sheet.config.to_string()])?;
    conn.execute("DELETE FROM _fields WHERE table_id=?1", [sheet.id])?;
    for (position, field) in sheet.fields.iter().enumerate() {
        conn.execute(
            "INSERT INTO _fields VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                field.id,
                sheet.id,
                sheet.name,
                field.name,
                position,
                field.kind,
                field.options.to_string(),
                field.description
            ],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::Library;
    use std::fs;

    #[test]
    fn note_024_sample_round_trip_when_supplied() {
        let Some(source) = std::env::var_os("NOTE_REFERENCE_SQLITE") else {
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("阅读清单.sqlite");
        let original = fs::read(source).unwrap();
        fs::write(&path, &original).unwrap();
        let library = Library::open(directory.path().into()).unwrap();
        let initial = library.read("阅读清单.sqlite").unwrap();
        let mut book: Book = serde_json::from_str(&initial.text).unwrap();
        let sheet = book
            .sheets
            .iter_mut()
            .find(|sheet| !sheet.records.is_empty())
            .unwrap();
        let name = sheet.name.clone();
        let id = sheet.records[0].id;
        let field_id = sheet
            .fields
            .iter()
            .find(|field| field.kind == "text")
            .unwrap()
            .id;
        sheet.records[0]
            .values
            .insert(field_id, Value::String("Tauri 往返验证".into()));
        library
            .save(
                "阅读清单.sqlite",
                &serde_json::to_string(&book).unwrap(),
                &initial.revision,
            )
            .unwrap();
        assert!(library
            .save("阅读清单.sqlite", &initial.text, &initial.revision)
            .is_err());
        let reread: Book =
            serde_json::from_str(&library.read("阅读清单.sqlite").unwrap().text).unwrap();
        let record = reread
            .sheets
            .iter()
            .find(|sheet| sheet.name == name)
            .unwrap()
            .records
            .iter()
            .find(|row| row.id == id)
            .unwrap();
        assert_eq!(record.values[&field_id], "Tauri 往返验证");
        assert_eq!(reread.sheets.len(), book.sheets.len());
        assert!(fs::read(&path).unwrap() != original);
    }

    #[test]
    fn sheet_config_round_trips_and_legacy_views_migrate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.sqlite");
        let book = Book {
            sheets: vec![Sheet {
                id: 1,
                name: "任务".into(),
                fields: vec![Field {
                    id: 2,
                    name: "标题".into(),
                    kind: "text".into(),
                    options: serde_json::json!({}),
                    description: String::new(),
                }],
                records: Vec::new(),
                config: serde_json::json!({ "row_height": "tall", "sorts": [{ "field": 2, "desc": true }] }),
                next_auto: 1,
            }],
        };
        write(&path, &book, None).unwrap();
        let reread: Book = serde_json::from_str(&read(&path).unwrap().unwrap()).unwrap();
        assert_eq!(reread.sheets[0].config["row_height"], "tall");
        assert_eq!(reread.sheets[0].config["sorts"][0]["field"], 2);

        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "UPDATE _tables SET config='{}';
             CREATE TABLE _views (id INTEGER PRIMARY KEY,table_id INTEGER,table_name TEXT,name TEXT,position INTEGER,type TEXT,config TEXT);
             INSERT INTO _views VALUES (9,1,'任务','全部',0,'grid','{\"row_height\":\"medium\"}');",
        )
        .unwrap();
        drop(conn);
        let legacy: Book = serde_json::from_str(&read(&path).unwrap().unwrap()).unwrap();
        assert_eq!(legacy.sheets[0].config["row_height"], "medium");

        let mut migrated = legacy;
        migrated.sheets[0].config = serde_json::json!({ "row_height": "short" });
        write(&path, &migrated, None).unwrap();
        let conn = Connection::open(&path).unwrap();
        let views: i64 = conn
            .query_row("SELECT count(*) FROM sqlite_schema WHERE name='_views'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(views, 0);
        let config: String = conn
            .query_row("SELECT config FROM _tables WHERE id=1", [], |row| row.get(0))
            .unwrap();
        assert!(config.contains("short"));
    }

    #[test]
    fn note_schema_and_wal_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project.sqlite");
        let book = Book {
            sheets: vec![Sheet {
                id: 1,
                name: "任务".into(),
                fields: vec![Field {
                    id: 2,
                    name: "工时".into(),
                    kind: "number".into(),
                    options: serde_json::json!({}),
                    description: String::new(),
                }],
                config: serde_json::json!({}),
                next_auto: 2,
                records: vec![Record {
                    id: 4,
                    auto: 1,
                    created: String::new(),
                    updated: String::new(),
                    values: BTreeMap::from([(2, Value::from(7))]),
                }],
            }],
        };
        write(&path, &book, None).unwrap();
        let raw = fs::read(&path).unwrap();
        let conn = Connection::open(&path).unwrap();
        let count: i64 = conn
            .query_row("SELECT 工时 FROM 任务 WHERE id=4", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 7);
        conn.execute_batch("PRAGMA journal_mode=WAL").unwrap();
        let base = revision(&path, &fs::read(&path).unwrap()).unwrap();
        conn.execute("UPDATE 任务 SET 工时=11 WHERE id=4", [])
            .unwrap();
        assert!(write(&path, &book, Some(&base)).is_err());
        let reread: Book = serde_json::from_str(&read(&path).unwrap().unwrap()).unwrap();
        assert_eq!(reread.sheets[0].records[0].values[&2], 11);
        drop(conn);
        assert_ne!(raw, fs::read(&path).unwrap());
    }
}
