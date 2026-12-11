use crate::workspace::Result;
use rusqlite::{
    fallible_iterator::FallibleIterator,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    types::ValueRef,
    Batch, Connection,
};
use serde::Serialize;
use std::time::{Duration, Instant};

#[derive(Serialize)]
pub struct SqlResult {
    pub statements: Vec<StatementResult>,
    pub written: bool,
    pub revision: String,
}

#[derive(Serialize)]
pub struct StatementResult {
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    affected: u64,
    truncated: bool,
}

fn authorize(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } | AuthAction::Transaction { .. }
        | AuthAction::Savepoint { .. } | AuthAction::Unknown { .. } => Authorization::Deny,
        AuthAction::Pragma { pragma_name, .. } => match pragma_name.to_ascii_lowercase().as_str() {
            "table_info" | "table_xinfo" | "table_list" | "index_list" | "index_info"
            | "index_xinfo" | "foreign_key_list" | "integrity_check" | "quick_check"
            | "database_list" => Authorization::Allow,
            _ => Authorization::Deny,
        },
        AuthAction::Function { function_name } if function_name.eq_ignore_ascii_case("load_extension") => Authorization::Deny,
        _ => Authorization::Allow,
    }
}

fn display(value: ValueRef<'_>) -> Option<String> {
    Some(match value {
        ValueRef::Null => return None,
        ValueRef::Integer(value) => value.to_string(),
        ValueRef::Real(value) => value.to_string(),
        ValueRef::Text(value) => {
            let value = String::from_utf8_lossy(value);
            match value.char_indices().nth(1024) {
                Some((cut, _)) => format!("{}…", &value[..cut]),
                None => value.into_owned(),
            }
        }
        ValueRef::Blob(value) => format!("BLOB · {} 字节", value.len()),
    })
}

pub(crate) fn execute(connection: &Connection, sql: &str, allow_write: bool) -> Result<(Vec<StatementResult>, bool)> {
    if sql.trim().is_empty() || sql.len() > 65_536 {
        return Err("请输入 SQL，长度须在 64 KiB 以内。".into());
    }
    if sql.contains('\0') { return Err("SQL 含有无效的空字符。".into()); }
    let previous_limit = connection.set_limit(Limit::SQLITE_LIMIT_LENGTH, 32 * 1024 * 1024).map_err(|error| error.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    connection.progress_handler(1000, Some(move || Instant::now() >= deadline));
    connection.authorizer(Some(authorize));
    let result = execute_batch(connection, sql, allow_write);
    connection.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    connection.progress_handler(0, None::<fn() -> bool>);
    let _ = connection.set_limit(Limit::SQLITE_LIMIT_LENGTH, previous_limit);
    result
}

fn execute_batch(connection: &Connection, sql: &str, allow_write: bool) -> Result<(Vec<StatementResult>, bool)> {
    let error = |error: rusqlite::Error| {
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
            "SQL 执行超时，未提交本次修改。".into()
        } else { error.to_string() }
    };
    let mut batch = Batch::new(connection, sql);
    let mut results = Vec::new();
    let mut written = false;
    let mut remaining: usize = 1024 * 1024;
    while let Some(mut statement) = batch.next().map_err(error)? {
        if results.len() == 32 { return Err("每次最多执行 32 条 SQL 语句。".into()); }
        let write = !statement.readonly();
        if write && !allow_write { return Err("此语句会修改数据库。请先勾选「允许写入」。".into()); }
        let before = connection.total_changes();
        let columns = statement.column_names().into_iter().map(str::to_owned).collect::<Vec<_>>();
        let mut rows = Vec::new();
        let mut truncated = false;
        if columns.is_empty() {
            statement.execute([]).map_err(error)?;
        } else {
            let mut cursor = statement.query([]).map_err(error)?;
            while let Some(row) = cursor.next().map_err(error)? {
                if !truncated && rows.len() < 250 && remaining > 0 {
                    let cells = (0..columns.len()).map(|index| row.get_ref(index).map(display)).collect::<std::result::Result<Vec<_>,_>>().map_err(error)?;
                    let size = cells.iter().map(|cell| cell.as_ref().map_or(4, |text| text.len() + 4)).sum::<usize>();
                    if size <= remaining { remaining -= size; rows.push(cells); }
                    else { truncated = true; if !write { break; } }
                } else {
                    truncated = true;
                    if !write { break; }
                }
            }
        }
        written |= write;
        results.push(StatementResult { columns, rows, affected: connection.total_changes() - before, truncated });
    }
    if results.is_empty() { return Err("没有可执行的 SQL 语句。".into()); }
    Ok((results, written))
}
