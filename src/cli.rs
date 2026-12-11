use note::workspace::{Library, Result};
use std::{ffi::OsString, path::PathBuf, process::ExitCode};

fn run(mut args: impl Iterator<Item = OsString>) -> Result<()> {
    let help = "note.exe --cli --library <资料库路径> ls | read <相对路径> | search <关键词>";
    let first = args.next();
    if first
        .as_deref()
        .is_none_or(|value| value == "--help" || value == "help")
    {
        println!("{help}");
        return Ok(());
    }
    if first.as_deref().is_none_or(|value| value != "--library") {
        return Err(help.into());
    }
    let root = PathBuf::from(args.next().ok_or(help)?);
    let command = args
        .next()
        .and_then(|value| value.into_string().ok())
        .ok_or(help)?;
    let argument = args.next().and_then(|value| value.into_string().ok());
    if args.next().is_some() {
        return Err(help.into());
    }
    let library = Library::open_existing(&root)?;
    if library.is_vault() {
        return Err("请在 Note 窗口打开加密资料库。".into());
    }
    let output = match (command.as_str(), argument) {
        ("ls", None) => serde_json::to_string_pretty(&library.listing()?),
        ("read", Some(path)) => serde_json::to_string_pretty(&library.read(&path)?),
        ("search", Some(query)) if !query.trim().is_empty() => {
            serde_json::to_string_pretty(&library.search(&query, false, false)?)
        }
        _ => return Err(help.into()),
    }
    .map_err(|error| error.to_string())?;
    println!("{output}");
    Ok(())
}

pub fn execute(args: impl Iterator<Item = OsString>) -> ExitCode {
    #[cfg(all(windows, not(debug_assertions)))]
    unsafe {
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
    match run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
