fn main() {
    // Restrict Windows static-import DLL resolution to System32 (0x800 =
    // LOAD_LIBRARY_SEARCH_SYSTEM32, Windows 10 1607+) so a DLL left beside the
    // installer in Downloads cannot hijack startup. Guard on target, not host,
    // so Linux/macOS and non-MSVC builds never receive an MSVC linker flag.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_os == "windows" && target_env == "msvc" {
        println!("cargo:rustc-link-arg=/DEPENDENTLOADFLAG:0x800");
    }
    tauri_build::build()
}
