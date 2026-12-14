fn main() {
    // Restrict Windows static-import DLL resolution to System32 (0x800 =
    // LOAD_LIBRARY_SEARCH_SYSTEM32, Windows 10 1607+) so a DLL left beside the
    // installer in Downloads cannot hijack startup. Guard on target, not host,
    // so Linux/macOS and non-MSVC builds never receive an MSVC linker flag.
    // The flag covers only the DLLs this program itself names. A DLL that one
    // of those names in turn follows its own setting, and DLLs loaded later
    // follow `only_system32_dlls()` in main.rs. `installer/planted-dll-sweep.ps1`
    // checks the whole start-up of a built installer; `setup/build.js` refuses
    // to ship one without the flag.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_os == "windows" && target_env == "msvc" {
        println!("cargo:rustc-link-arg=/DEPENDENTLOADFLAG:0x800");
    }
    tauri_build::build()
}
