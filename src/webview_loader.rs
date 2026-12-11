use std::{ffi::c_void, fs, io, os::windows::ffi::OsStrExt, ptr, sync::RwLock};
use windows_sys::Win32::{
    Foundation::{FreeLibrary, HMODULE},
    System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32},
    UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR},
};

type Create = unsafe extern "system" fn(*const u16, *const u16, *mut c_void, *mut c_void) -> i32;
type Version = unsafe extern "system" fn(*const u16, *mut *mut u16) -> i32;

static EXPORTS: RwLock<Option<(Create, Version)>> = RwLock::new(None);

pub struct Loader {
    module: HMODULE,
    _directory: tempfile::TempDir,
    registered: bool,
}

impl Drop for Loader {
    fn drop(&mut self) {
        if self.registered {
            *EXPORTS.write().unwrap() = None;
        }
        unsafe { FreeLibrary(self.module) };
    }
}

impl Loader {
    pub fn load() -> io::Result<Self> {
        let directory = tempfile::Builder::new()
            .prefix("Note-WebView2-")
            .tempdir()?;
        let path = directory.path().join("WebView2Loader.dll");
        fs::write(&path, include_bytes!("vendor/webview2-loader-x64.bin"))?;
        let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        let module =
            unsafe { LoadLibraryExW(path.as_ptr(), ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32) };
        if module.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut loader = Self {
            module,
            _directory: directory,
            registered: false,
        };
        let create = unsafe {
            GetProcAddress(
                module,
                c"CreateCoreWebView2EnvironmentWithOptions".as_ptr().cast(),
            )
        }
        .ok_or_else(io::Error::last_os_error)?;
        let version = unsafe {
            GetProcAddress(
                module,
                c"GetAvailableCoreWebView2BrowserVersionString"
                    .as_ptr()
                    .cast(),
            )
        }
        .ok_or_else(io::Error::last_os_error)?;
        // The signatures match the two exports used by webview2-com on Windows x64.
        let exports = unsafe {
            (
                std::mem::transmute::<_, Create>(create),
                std::mem::transmute::<_, Version>(version),
            )
        };
        let mut current = EXPORTS.write().unwrap();
        if current.is_some() {
            return Err(io::Error::other("WebView2 加载器已初始化"));
        }
        *current = Some(exports);
        loader.registered = true;
        Ok(loader)
    }
}

pub fn show_error(error: &io::Error) {
    let message: Vec<_> = format!("无法启动 Note 的 WebView2 加载器。\n{error}")
        .encode_utf16()
        .chain([0])
        .collect();
    let title: Vec<_> = "Note".encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_ICONERROR,
        )
    };
}

// Resolve GNU binding references here, so Windows can start Note before the
// embedded Microsoft loader has been materialized in the private temp directory.
#[export_name = "__imp_CreateCoreWebView2EnvironmentWithOptions"]
pub static CREATE_IMPORT: Create = create_environment;
#[export_name = "__imp_GetAvailableCoreWebView2BrowserVersionString"]
pub static VERSION_IMPORT: Version = browser_version;

#[export_name = "CreateCoreWebView2EnvironmentWithOptions"]
unsafe extern "system" fn create_environment(
    browser: *const u16,
    data: *const u16,
    options: *mut c_void,
    handler: *mut c_void,
) -> i32 {
    match *EXPORTS.read().unwrap() {
        Some((create, _)) => unsafe { create(browser, data, options, handler) },
        None => 0x80004005_u32 as i32,
    }
}

#[export_name = "GetAvailableCoreWebView2BrowserVersionString"]
unsafe extern "system" fn browser_version(browser: *const u16, version: *mut *mut u16) -> i32 {
    match *EXPORTS.read().unwrap() {
        Some((_, get_version)) => unsafe { get_version(browser, version) },
        None => 0x80004005_u32 as i32,
    }
}
