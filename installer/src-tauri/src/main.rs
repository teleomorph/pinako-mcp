// Prevents a second console window from appearing on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod connections;
#[cfg(windows)]
mod payload;
mod replace;

use connections::{inspect, is_our_entry, toml_header, toml_inline_entry, toml_inline_map, toml_string_lines, with_key, Inspected, Status, Target, LEGACY_SERVER_KEYS, SERVER_KEY};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

const MCP_BASE_URL: &str = "http://127.0.0.1:37421/mcp";
const HOST_NAME: &str = "com.pinako.mcp";

// ── Local access token (ai-todo #67) ─────────────────────────────────────────
// The URL written into every client config carries a machine-local token; the
// bridge shares no data with a tokenless connection (#67 Tier C; read-only
// before it). Rather than reimplement
// token generation here (a third implementation after host.js and
// setup/token.js — three chances to drift on path or format), ask the service
// binary we just installed to create-or-read it and print it.
//
// Resolved once per run so every client in one install gets the same value.
// On failure we fall back to the bare URL: those clients connect but are told
// to re-run the installer, which beats failing the whole install.
// Only a VALIDATED tokened URL is cached. Caching the fallback was a silent
// read-only trap: if the very first call happened while the service binary was
// missing or AV-locked (it is written milliseconds earlier and is ~90 MB), the
// bare URL was memoized for the rest of the process, so every client written
// afterwards got a tokenless config even though a valid token existed on disk
// by then — and nothing was shown to the user.
fn mcp_url_get() -> String {
    static URL: OnceLock<String> = OnceLock::new();
    if let Some(u) = URL.get() {
        return u.clone();
    }
    let service = pinako_dir().join(service_binary_name());
    let token = match std::process::Command::new(&service).arg("--print-token").output() {
        Ok(out) if out.status.success() => {
            let t = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if t.len() >= 32 && t.chars().all(|c| c.is_ascii_hexdigit()) { Some(t) } else { None }
        }
        _ => None,
    };
    match token {
        Some(t) => {
            let url = format!("{MCP_BASE_URL}?token={t}");
            let _ = URL.set(url.clone()); // cache successes only
            url
        }
        // Do NOT cache: a later call in the same run may succeed once the
        // binary settles, and that client deserves a working config.
        None => MCP_BASE_URL.to_string(),
    }
}

/// True when the token could not be resolved, so the UI can warn instead of
/// silently configuring every client read-only.
fn mcp_url_is_tokenless(url: &str) -> bool {
    !url.contains("?token=")
}

// Read-only MCP tools — pre-populated into Cline / Roo Code `autoApprove`
// arrays so the AI client doesn't prompt the user before each call. Limited
// to tools that DO NOT modify user data (reads only). Mirrors the
// readOnlyHint=true set on each tool in pinako-mcp/host.js TOOL_ANNOTATIONS,
// and the READ_ONLY_TOOLS list in pinako-mcp/setup/configure.js. Keep these
// three lists in sync when adding/removing tools.
//
// 2026-05-25 (security review): removed 11 Phase 4.5-F auto-organize tool
// names (auto_organize_bookmarks, apply_heuristic_organize, propose_*,
// refine_folder_outliers, resolve_duplicate_landings, get_organize_state,
// get_observations, record_observation, summarize_organize_results,
// complete_organize_sort). Those MCP tools were deleted when auto-organize
// moved to the extension popup; pre-approving deleted-then-recycled names
// would be a latent privesc surface if any name is ever reused with write
// semantics. Also added search_pinako (was always read-only in host.js).
const READ_ONLY_TOOLS: &[&str] = &[
    "get_tree",
    "search_tabs",
    "search_pinako",
    "list_libraries",
    "get_library",
    "get_main_tree_notes",
    "get_bookmarks",
    "list_browsers",
    "find_duplicates",
    "get_tree_summary",
    "search_docs",
];

// Hardcode once the extension is published to the Chrome Web Store.
// Format: 32 lowercase letters, e.g. "abcdefghijklmnopqrstuvwxyzabcdef"
const PROD_EXT_ID: Option<&str> = Some("clakbccnkfpmpfooiiffomhknnfcodgd");

// build.js packages the service for the native GUI target before cargo runs.
// Windows embeds the compressed signed service and its matching metadata.
// Other platforms embed the original service.
#[cfg(all(windows, not(target_arch = "x86_64")))]
compile_error!("The Windows GUI installer requires a Windows x64 target");
#[cfg(target_os = "windows")]
static SERVICE_COMPRESSED: &[u8] = include_bytes!("../../../dist/pinako-mcp-service.exe.br");
#[cfg(target_os = "windows")]
static SERVICE_METADATA: &[u8] = include_bytes!("../../../dist/pinako-mcp-service.exe.br.json");

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
static SERVICE_BINARY: &[u8] = include_bytes!("../../../dist/pinako-mcp-service-linux-x64");
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
static SERVICE_BINARY: &[u8] = include_bytes!("../../../dist/pinako-mcp-service-linux-arm64");

#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
static SERVICE_BINARY: &[u8] = include_bytes!("../../../dist/pinako-mcp-service-mac-x64");
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
static SERVICE_BINARY: &[u8] = include_bytes!("../../../dist/pinako-mcp-service-mac-arm64");

#[cfg(all(any(target_os = "linux", target_os = "macos"), not(any(target_arch = "x86_64", target_arch = "aarch64"))))]
compile_error!("The GUI installer has no service payload for this processor");

// ── Platform paths ────────────────────────────────────────────────────────────

fn home() -> PathBuf {
    // On Windows the AI apps (and setup/paths.js) go by USERPROFILE; dirs does not.
    #[cfg(target_os = "windows")]
    if let Some(p) = std::env::var_os("USERPROFILE").map(PathBuf::from).filter(|p| p.is_absolute() && p.is_dir()) {
        return p;
    }
    dirs::home_dir().expect("could not determine home directory")
}

fn appdata() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        std::env::var("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home().join("AppData").join("Roaming"))
    }
    #[cfg(target_os = "linux")]
    {
        home().join(".config")
    }
    #[cfg(target_os = "macos")]
    {
        home().join("Library").join("Application Support")
    }
}

fn pinako_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        appdata().join("Pinako")
    }
    #[cfg(target_os = "linux")]
    {
        home().join(".local").join("share").join("pinako")
    }
    #[cfg(target_os = "macos")]
    {
        home().join("Library").join("Application Support").join("Pinako")
    }
}

fn service_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    { "pinako-mcp-service.exe" }
    #[cfg(not(target_os = "windows"))]
    { "pinako-mcp-service" }
}

// ── Tauri commands ────────────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
struct ClientInfo {
    id:       String,
    label:    String,
    detected: bool,
    /// "yes", "no", or "unreadable" (cannot tell).
    connected: &'static str,
    note:     Option<String>,
}

fn client(id: &str, label: &str, detect: PathBuf, note: Option<&str>) -> ClientInfo {
    ClientInfo {
        id:       id.into(),
        label:    label.into(),
        detected: detect.exists(),
        connected: match inspect_client(id, None).connected {
            Status::Yes => "yes",
            Status::No => "no",
            Status::Unreadable => "unreadable",
        },
        note:     note.map(Into::into),
    }
}

fn local_appdata() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home().join("AppData").join("Local"))
    }
    #[cfg(target_os = "linux")]
    { home().join(".local").join("share") }
    #[cfg(target_os = "macos")]
    { home().join("Library").join("Application Support") }
}

/// Claude Desktop's settings files that are in use, the one it reads first.
/// Windows: since 3.1623 (2026-10-20) everything but the Microsoft Store version
/// lives in %LOCALAPPDATA%\Claude-Data\<package family>, and each home it moved
/// out of holds a `.user-data-left.*` marker (and may hold a dead settings file).
/// Before that: the package's own folder when there is one, else %APPDATA%\Claude.
/// exists() can fail for a package's virtualized folder even when the data is
/// reachable, so there only the marker rules a folder out.
/// Mirrors claudeDesktopFiles() in setup/detect.js.
fn claude_desktop_files(appdata: &Path) -> Vec<PathBuf> {
    let file = |d: &Path| d.join("claude_desktop_config.json");
    let classic = appdata.join("Claude");
    if !cfg!(windows) {
        return vec![file(&classic)];
    }
    let names = |d: &Path| -> Vec<String> {
        std::fs::read_dir(d).into_iter().flatten().flatten()
            .filter_map(|e| e.file_name().into_string().ok()).collect()
    };
    let left = |d: &Path| names(d).iter().any(|n| n.starts_with(".user-data-left"));
    let homes = |d: PathBuf| -> Vec<PathBuf> {
        names(&d).into_iter()
            .filter(|n| { let n = n.to_lowercase(); n.starts_with("claude_") || n.contains(".claude_") })
            .map(|n| d.join(n)).collect()
    };
    let moved: Vec<PathBuf> = homes(local_appdata().join("Claude-Data")).iter()
        .filter(|d| d.is_dir() && !left(d)).map(|d| file(d)).collect();
    let store: Vec<PathBuf> = homes(local_appdata().join("Packages")).into_iter()
        .map(|d| d.join("LocalCache").join("Roaming").join("Claude"))
        .filter(|d| !left(d)).map(|d| file(&d)).collect();
    let last = if moved.is_empty() && !left(&classic) { Some(file(&classic)) } else { None };
    moved.into_iter().chain(store).chain(last).collect()
}

fn detect_claude_desktop(appdata: &Path) -> ClientInfo {
    let mut info = client("claude-desktop", "Claude Desktop", appdata.join("Claude"), None);
    let packages = local_appdata().join("Packages");
    info.detected = claude_desktop_files(appdata).iter()
        .any(|p| p.parent().is_some_and(Path::exists) || (cfg!(windows) && p.starts_with(&packages)));
    info
}

// ── Connections ──────────────────────────────────────────────────────────────

/// Every settings file that may hold our entry for this client, in the order the
/// app prefers them, and whether only the first one that exists is what the app
/// reads (the others are older homes of the same settings).
/// Mirrors clientFiles() in setup/detect.js.
fn client_files(id: &str) -> (Vec<(PathBuf, String)>, bool) {
    let h = home();
    let a = appdata();
    let storage = |ext: &str, file: &str| {
        a.join("Code").join("User").join("globalStorage").join(ext).join("settings").join(file)
    };
    let mut first = false;
    let paths: Vec<PathBuf> = match id {
        "claude-code" => vec![h.join(".claude.json")],
        "claude-desktop" => {
            first = true;
            claude_desktop_files(&a)
        }
        "cursor" => vec![h.join(".cursor").join("mcp.json")],
        "windsurf" => vec![h.join(".codeium").join("windsurf").join("mcp_config.json")],
        "antigravity" => {
            first = true;
            vec![h.join(".gemini").join("config").join("mcp_config.json"),
                 h.join(".gemini").join("antigravity").join("mcp_config.json")]
        }
        "gemini-cli" => vec![h.join(".gemini").join("settings.json")],
        "cline" => vec![storage("saoudrizwan.claude-dev", "cline_mcp_settings.json"),
                        h.join(".cline").join("data").join("settings").join("cline_mcp_settings.json")],
        "roo-code" => vec![storage("rooveterinaryinc.roo-cline", "mcp_settings.json")],
        "zoo-code" => vec![storage("zoocodeorganization.zoo-code", "mcp_settings.json")],
        "vscode" => {
            // `code --add-mcp` writes the ACTIVE profile, which may be a named one.
            let user = a.join("Code").join("User");
            let profiles = std::fs::read_dir(user.join("profiles")).into_iter().flatten().flatten()
                .map(|e| e.path().join("mcp.json"));
            [user.join("mcp.json")].into_iter().chain(profiles).collect()
        }
        "continue" => {
            first = true;
            let dir = h.join(".continue");
            let mut files = vec![(dir.join("mcpServers").join("pinako.yaml"), "continue".to_string())];
            // Continue ignores the old config.json once it has a config.yaml.
            if !dir.join("config.yaml").exists() {
                files.push((dir.join("config.json"), "continue-json".into()));
            }
            return (files, first);
        }
        "codex" => vec![h.join(".codex").join("config.toml")],
        "grok" => vec![grok_home().join("config.toml")],
        "kimi-code" => vec![kimi_code_home().join("mcp.json")],
        "openclaw" => vec![openclaw_home().join("openclaw.json")],
        "hermes" => vec![hermes_home().join("config.yaml")],
        _ => vec![],
    };
    (paths.into_iter().map(|p| (p, id.to_string())).collect(), first)
}

/// The text of a settings file: None when there is none, an error when it cannot be read.
fn read_settings(path: &Path) -> Result<Option<String>, String> {
    use std::io::ErrorKind;
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(format!("{} could not be read ({e})", path.display())),
    }
}

/// None when the file does not exist.
fn inspect_file(path: &Path, kind: &str, target: Option<&Target>) -> Option<Inspected> {
    match read_settings(path) {
        Ok(None) => None,
        Ok(Some(text)) => Some(inspect(kind, &text, target)),
        Err(_) => Some(Inspected { status: Status::Unreadable, next: None }),
    }
}

struct ClientState {
    /// The files it reads that hold our entry.
    ours: Vec<(PathBuf, String)>,
    connected: Status,
    unreadable: bool,
}

fn inspect_client(id: &str, target: Option<&Target>) -> ClientState {
    let (files, first) = client_files(id);
    let mut live: Vec<_> = files.into_iter()
        .filter_map(|(p, k)| inspect_file(&p, &k, target).map(|r| (p, k, r.status)))
        .collect();
    if first {
        live.truncate(1);
    }
    let unreadable = live.iter().any(|f| f.2 == Status::Unreadable);
    let connected = if live.iter().any(|f| f.2 == Status::Yes) { Status::Yes }
        else if unreadable { Status::Unreadable }
        else { Status::No };
    ClientState {
        ours: live.into_iter().filter(|f| f.2 == Status::Yes).map(|f| (f.0, f.1)).collect(),
        connected,
        unreadable,
    }
}

/// An update: bring the connections that already exist up to date, and make no
/// new ones. Only files that hold our entry are touched, and only the parts of
/// it that make it connect (connections.rs). Mirrors refreshClients() in
/// setup/configure.js.
fn refresh_clients(log: &mut Vec<String>, service_path: &Path) {
    let url = mcp_url_get();
    // Without the access key a working entry is left as it was.
    let target = url.split_once("?token=").map(|(_, token)| Target {
        token: token.to_string(),
        service: service_path.to_string_lossy().into_owned(),
    });
    for c in clients() {
        let state = inspect_client(&c.id, target.as_ref());
        let label = client_label(&c.id);
        let mut error = None;
        if let Some(t) = &target {
            for (path, kind) in &state.ours {
                if let Err(e) = refresh_file(&c.id, path, kind, t) {
                    error = Some(e);
                }
            }
        }
        if let Some(e) = error {
            log.push(format!("⚠  {label}: {e}"));
        } else if state.unreadable {
            log.push(format!("⚠  {label} was left as it was: its settings could not be read."));
        } else if state.connected == Status::Yes {
            if target.is_none() {
                log.push(format!("⚠  {label} was left as it was: the access key could not be read."));
                continue;
            }
            log.push(format!("✓  {label} stays connected"));
            if c.id == "claude-code" {
                log.extend(install_claude_plugin(service_path));
            }
        }
    }
}

fn refresh_file(id: &str, path: &Path, kind: &str, target: &Target) -> Result<(), String> {
    if id == "claude-code" {
        refresh_via_claude_cli(path, target)?;
    }
    // Read again: the app may have saved since the first look.
    match inspect_file(path, kind, Some(target)) {
        Some(Inspected { status: Status::Unreadable, .. }) => Err(format!("{} could not be read", path.display())),
        Some(Inspected { next: Some(next), .. }) => write_text(path, &next),
        _ => Ok(()),
    }
}

/// Claude Code's own command owns the locking of its live file, so a plain entry
/// goes through it. Whatever it leaves undone is caught by the read that follows;
/// an entry it removed and could not add back is put back here.
fn refresh_via_claude_cli(path: &Path, target: &Target) -> Result<(), String> {
    let cfg = read_json(path)?;
    for key in [SERVER_KEY].iter().chain(LEGACY_SERVER_KEYS) {
        let entry = &cfg["mcpServers"][*key];
        let Some(e) = entry.as_object().filter(|_| is_our_entry(entry)) else { continue };
        let url = e.get("url").and_then(|u| u.as_str()).unwrap_or("");
        let now_url = with_key(url, target);
        if e.keys().any(|k| k != "type" && k != "url") || (now_url == url && entry["type"] == "http") {
            continue;
        }
        // The command line is a shell's on Windows: only our own address goes there.
        if now_url != format!("{MCP_BASE_URL}?token={}", target.token) {
            continue;
        }
        run_claude_cli(&["mcp", "remove", key, "--scope", "user"]);
        if run_claude_cli(&["mcp", "add", "--scope", "user", "--transport", "http", key, &now_url]) {
            continue;
        }
        let mut now = read_json(path)?;
        if now["mcpServers"][*key].is_object() {
            continue;
        }
        ensure_obj(&mut now, "mcpServers");
        now["mcpServers"][*key] = serde_json::json!({ "type": "http", "url": now_url });
        write_json(path, &now)?;
    }
    Ok(())
}

// ── Server key ───────────────────────────────────────────────────────────────
// The config key is what Claude Desktop, Cursor, Claude Code and most other
// clients show as the server's name — none of them read serverInfo.title for
// a local server. Capitalised 2026-09-17 (owner request: every client listed
// the bridge as "pinako"). Every writer drops the pre-rename key on the way,
// so a re-install over an older bridge never leaves two local entries.
// SERVER_KEY and LEGACY_SERVER_KEYS live in connections.rs.

/// Set our entry on a servers map, removing any pre-rename key first.
fn put_server_entry(map: &mut serde_json::Value, entry: serde_json::Value) {
    if let Some(obj) = map.as_object_mut() {
        for k in LEGACY_SERVER_KEYS {
            obj.remove(*k);
        }
        obj.insert(SERVER_KEY.to_string(), entry);
    }
}

/// Drop only the pre-rename keys from `<file>[map_key]` (best effort; an
/// unparseable file is the user's business, not ours).
fn prune_legacy_keys(path: &Path, map_key: &str) {
    let Ok(mut cfg) = read_json(path) else { return };
    let Some(map) = cfg[map_key].as_object_mut() else { return };
    let mut changed = false;
    for k in LEGACY_SERVER_KEYS {
        changed |= map.remove(*k).is_some();
    }
    if !changed {
        return;
    }
    if map.is_empty() {
        if let Some(root) = cfg.as_object_mut() {
            root.remove(map_key);
        }
    }
    let _ = write_json(path, &cfg);
}

fn write_claude_desktop_config(path: &Path) -> Result<(), String> {
    let mcp_url = mcp_url_get();
    let mut cfg = read_json(path)?;
    ensure_obj(&mut cfg, "mcpServers");
    // Claude Desktop only supports stdio MCP servers (command + args).
    // Use the bundled pinako-mcp-service binary in --stdio-mcp mode as a
    // self-contained stdio↔HTTP bridge — no Node.js dependency on the
    // end user's machine.
    let service_path = pinako_dir().join(service_binary_name());
    put_server_entry(&mut cfg["mcpServers"], serde_json::json!({
        "command": service_path.to_string_lossy(),
        "args": ["--stdio-mcp", mcp_url],
    }));
    write_json(path, &cfg)
}

// ── Home-dir resolution for clients with env overrides ───────────────────────

fn env_or_home(var: &str, default_leaf: &str) -> PathBuf {
    std::env::var_os(var)
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(default_leaf))
}

fn grok_home() -> PathBuf { env_or_home("GROK_HOME", ".grok") }
fn kimi_code_home() -> PathBuf { env_or_home("KIMI_CODE_HOME", ".kimi-code") }
fn openclaw_home() -> PathBuf { env_or_home("OPENCLAW_STATE_DIR", ".openclaw") }

/// Hermes: HERMES_HOME wins; the native Windows installer uses
/// %LOCALAPPDATA%\hermes rather than the POSIX ~/.hermes, so probe both and
/// prefer whichever exists (LOCALAPPDATA first — it's the Windows default).
fn hermes_home() -> PathBuf {
    if let Some(p) = std::env::var_os("HERMES_HOME") {
        return PathBuf::from(p);
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    candidates.push(local_appdata().join("hermes"));
    candidates.push(home().join(".hermes"));
    candidates.iter().find(|p| p.exists()).cloned()
        .unwrap_or_else(|| candidates[0].clone())
}

#[derive(Serialize)]
struct Detection {
    /// The Bridge is already on this computer, or an app is already connected to
    /// it. Either way the person's own choices stand: nothing is ticked for them.
    update:  bool,
    clients: Vec<ClientInfo>,
}

/// What is on this machine: is this an update, and which AI apps are here?
#[tauri::command]
fn detect_clients() -> Detection {
    let clients = clients();
    Detection {
        update: replace::has_program(&pinako_dir().join(service_binary_name()))
            || clients.iter().any(|c| c.connected == "yes"),
        clients,
    }
}

fn clients() -> Vec<ClientInfo> {
    let h = home();
    let a = appdata();
    vec![
        client("claude-code", "Claude Code",
            h.join(".claude"), None),
        detect_claude_desktop(&a),
        client("cursor", "Cursor",
            h.join(".cursor"), None),
        client("windsurf", "Windsurf",
            h.join(".codeium").join("windsurf"), None),
        client("antigravity", "Antigravity",
            h.join(".gemini").join("antigravity"), None),
        // Gemini CLI: detect on the settings FILE, not ~/.gemini — that dir
        // also exists on Antigravity-only machines.
        client("gemini-cli", "Gemini CLI",
            h.join(".gemini").join("settings.json"),
            Some("Consumer service retired June 2026; enterprise/API-key installs still work")),
        client("cline", "Cline (VS Code extension)",
            a.join("Code").join("User").join("globalStorage")
             .join("saoudrizwan.claude-dev"), None),
        client("roo-code", "Roo Code (VS Code extension)",
            a.join("Code").join("User").join("globalStorage")
             .join("rooveterinaryinc.roo-cline"),
            Some("Discontinued upstream (May 2026); Zoo Code is the successor")),
        client("zoo-code", "Zoo Code (VS Code extension)",
            a.join("Code").join("User").join("globalStorage")
             .join("zoocodeorganization.zoo-code"), None),
        client("vscode", "VS Code (Copilot agent mode)",
            a.join("Code").join("User"),
            Some("Requires VS Code 1.102+ with Copilot chat enabled")),
        client("continue", "Continue.dev",
            h.join(".continue"),
            Some("Discontinued upstream (acquired by Cursor); existing installs still work")),
        client("codex", "ChatGPT-Codex (app / CLI / IDE)",
            h.join(".codex"),
            Some("Shared by the ChatGPT-Codex desktop app, Codex CLI, and IDE extension. The Windows app may clear the entry on launch (OpenAI bug #24718) — re-run to restore.")),
        client("grok", "Grok Build",
            grok_home(), None),
        client("kimi-code", "Kimi Code",
            kimi_code_home(), None),
        client("openclaw", "OpenClaw",
            openclaw_home(),
            Some("Restart the OpenClaw gateway after install to pick up the new server")),
        client("hermes", "Hermes",
            hermes_home(), None),
    ]
}

/// Why an install stopped. `had_previous` says whether a Bridge is still there
/// to fall back on, so the wizard never claims one that does not exist.
#[derive(Serialize)]
struct InstallError {
    message: String,
    had_previous: bool,
}

// The worker owns this guard for as long as it might change the installation.
// A close request and the beginning of work compete in the same atomic state,
// so neither can slip through while the other has won.
const IDLE: u8 = 0;
const WORKING: u8 = 1;
const CLOSING: u8 = 2;

struct InstallerActivity {
    state: AtomicU8,
}
struct ActivityGuard<'a>(&'a InstallerActivity);

impl InstallerActivity {
    const fn new() -> Self { Self { state: AtomicU8::new(IDLE) } }

    fn begin(&self) -> Option<ActivityGuard<'_>> {
        self.state.compare_exchange(IDLE, WORKING, Ordering::AcqRel, Ordering::Acquire)
            .ok().map(|_| ActivityGuard(self))
    }

    fn request_close(&self) -> bool {
        matches!(self.state.compare_exchange(IDLE, CLOSING, Ordering::AcqRel, Ordering::Acquire), Ok(_) | Err(CLOSING))
    }
}

impl Drop for ActivityGuard<'_> {
    fn drop(&mut self) { self.0.state.store(IDLE, Ordering::Release); }
}

static ACTIVITY: InstallerActivity = InstallerActivity::new();

// The atomic state covers this window. A second copy of the installer can
// run in another process. Windows releases this exclusive handle on exit,
// including an abrupt exit. An existing lock file alone never blocks setup.
#[cfg(windows)]
fn installer_lock(dir: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create(true).truncate(false)
        .share_mode(0).open(dir.join(".installer.lock"))
}

/// Run the full installation: an update refreshes the apps already connected,
/// a first install connects the ones the user selected.
/// Returns a log of result lines for display in the wizard.
#[tauri::command]
async fn install(update: bool, selected_ids: Vec<String>) -> Result<Vec<String>, InstallError> {
    let guard = ACTIVITY.begin().ok_or_else(|| InstallError {
        message: "An installation is already in progress.".into(),
        had_previous: replace::has_program(&pinako_dir().join(service_binary_name())),
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        install_blocking(update, selected_ids)
    }).await.map_err(|e| InstallError {
        message: format!("Installation failed: {e}"),
        had_previous: replace::has_program(&pinako_dir().join(service_binary_name())),
    })?
}

fn install_blocking(update: bool, selected_ids: Vec<String>) -> Result<Vec<String>, InstallError> {
    let mut log = Vec::<String>::new();
    let pd = pinako_dir();

    // 1. Create Pinako data directory
    std::fs::create_dir_all(&pd)
        .map_err(|e| InstallError {
            message: format!("Failed to create Pinako directory: {e}"),
            had_previous: false,
        })?;

    #[cfg(windows)]
    let _lock = installer_lock(&pd).map_err(|e| InstallError {
        message: format!("Could not start installation: {e}"),
        had_previous: replace::has_program(&pd.join(service_binary_name())),
    })?;

    // 2. Put the new service in place, THEN stop the old one (replace.rs).
    let svc_name = service_binary_name();
    let service_path = pd.join(svc_name);
    #[cfg(windows)]
    let replacement = payload::replace_compressed(&service_path, SERVICE_COMPRESSED, SERVICE_METADATA);
    #[cfg(not(windows))]
    let replacement = replace::replace_binary(&service_path, SERVICE_BINARY);
    replacement.map_err(|e| InstallError {
        message: format!("Failed to install {svc_name}: {e}"),
        had_previous: service_path.exists(),
    })?;
    let stopped = replace::stop_processes(&service_path);
    replace::delete_old_copies(&service_path);
    log.push("✓  Installed Pinako MCP service".into());
    if !stopped {
        log.push("⚠  The old AI Bridge is still running. Restart your browser and AI apps to switch to the new one.".into());
    }

    // 3. Register Chrome native messaging host
    match install_native_host(&pd, &service_path) {
        Ok(())  => log.push("✓  Registered Chrome native messaging host".into()),
        Err(e)  => log.push(format!("⚠  Native host skipped: {e}")),
    }

    // 4. The AI apps
    if update {
        refresh_clients(&mut log, &service_path);
    } else {
        connect_clients(&selected_ids, &mut log, &service_path);
    }

    Ok(log)
}

/// "Connect more apps", after an update: only what the user picked.
#[tauri::command]
async fn connect(selected_ids: Vec<String>) -> Vec<String> {
    let Some(guard) = ACTIVITY.begin() else {
        return vec!["⚠  An installation is already in progress.".into()];
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        connect_blocking(&selected_ids)
    }).await.unwrap_or_else(|e| vec![format!("⚠  Could not connect apps: {e}")])
}

fn connect_blocking(selected_ids: &[String]) -> Vec<String> {
    // Connect writes the same client files as Install, including when the
    // commands came from two different wizard processes.
    let pd = pinako_dir();
    #[cfg(windows)]
    let Ok(_lock) = installer_lock(&pd) else {
        return vec!["⚠  An installation is already in progress.".into()];
    };
    let mut log = Vec::new();
    if mcp_url_is_tokenless(&mcp_url_get()) {
        // Without the key the apps would look connected and get nothing.
        return vec!["⚠  No apps were connected: the access key could not be read.".into()];
    }
    connect_clients(selected_ids, &mut log, &pd.join(service_binary_name()));
    log
}

fn connect_clients(ids: &[String], log: &mut Vec<String>, service_path: &Path) {
    let h = home();
    let a = appdata();
    for id in ids {
        match configure_client(id, &h, &a) {
            Ok(()) => {
                log.push(format!("✓  Configured {}", client_label(id)));
                // Claude Code also gets the project-context plugin, which is a
                // separate artifact from the MCP server entry and lives in the
                // user's own skills directory. Only after the client itself was
                // configured: a plugin without a server to talk to is a hook
                // that can never do anything.
                if id == "claude-code" {
                    log.extend(install_claude_plugin(service_path));
                }
            }
            Err(e) => log.push(format!("⚠  {}: {e}", client_label(id))),
        }
    }
}

/// Ask the service binary we just wrote to install the Claude Code
/// project-context plugin. Same pattern as `--print-token`: the JavaScript side
/// owns the five hard-won install rules once, rather than growing a second copy
/// of them here in a third language.
///
/// THIS STEP CAN NEVER FAIL THE INSTALL. Everything else the installer does is
/// what the user came for; automatic project context is an extra. Three
/// outcomes, and each returns at most one line for the result log:
///   exit 0  — installed. Surface the binary's own first line.
///   exit 3  — this build carries no plugin to install. Say nothing at all.
///   other   — could not run it. Say so honestly, and say the rest is fine.
fn install_claude_plugin(service: &Path) -> Option<String> {
    match std::process::Command::new(service)
        .arg("--install-claude-plugin")
        .output()
    {
        Ok(out) if out.status.success() => {
            let line = String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            if line.is_empty() { None } else { Some(format!("✓  {line}")) }
        }
        Ok(out) if out.status.code() == Some(3) => None,
        _ => Some(format!(
            "⚠  Automatic project context for Claude Code was not set up, because the AI Bridge program at {} could not be run. Everything else installed normally. Run the installer again after fixing this.",
            service.display()
        )),
    }
}

/// Open a URL in the system default browser.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(windows_cmd())
            .args(["/c", "start", "", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Close the installer window.
#[tauri::command]
fn quit() {
    if ACTIVITY.request_close() {
        std::process::exit(0);
    }
}

/// The URL a user must paste to hand-configure an app the installer didn't
/// detect. Must be the TOKENED one: the completion screen used to print a
/// hardcoded bare URL, which silently grants read-only access, while the
/// release notes told hand-configuring users to take the URL from that screen.
/// `tokenless` lets the UI warn instead of handing over a crippled URL.
#[tauri::command]
fn mcp_url() -> serde_json::Value {
    let url = mcp_url_get();
    serde_json::json!({ "url": url, "tokenless": mcp_url_is_tokenless(&url) })
}

// ── Native host ───────────────────────────────────────────────────────────────

fn install_native_host(pinako_dir: &Path, service_path: &Path) -> Result<(), String> {
    let ext_id = PROD_EXT_ID
        .map(String::from)
        .or_else(|| std::env::var("PINAKO_EXT_ID").ok())
        .ok_or("Extension ID not set (pending Chrome Web Store publish)")?;

    if ext_id.len() != 32 || !ext_id.chars().all(|c| c.is_ascii_lowercase()) {
        return Err(format!("Invalid extension ID: {ext_id}"));
    }

    // Compute allowed_origins: primary ID + optional dev ID + any IDs already
    // allowed by a previous install. Merging means re-installs never silently
    // revoke access from extensions that worked before.
    let manifest_path = pinako_dir.join("pinako-native-host.json");
    let mut allowed: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    allowed.insert(format!("chrome-extension://{ext_id}/"));
    if let Ok(dev_id) = std::env::var("PINAKO_DEV_EXT_ID") {
        if dev_id.len() == 32 && dev_id.chars().all(|c| c.is_ascii_lowercase()) {
            allowed.insert(format!("chrome-extension://{dev_id}/"));
        }
    }
    if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
        if let Ok(prev) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(arr) = prev.get("allowed_origins").and_then(|v| v.as_array()) {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        // Validate format before keeping: chrome-extension://<32 lowercase>/
                        let valid = s.starts_with("chrome-extension://")
                            && s.ends_with('/')
                            && s.len() == "chrome-extension://".len() + 32 + 1
                            && s["chrome-extension://".len()..s.len() - 1]
                                .chars()
                                .all(|c| c.is_ascii_lowercase());
                        if valid {
                            allowed.insert(s.to_string());
                        }
                    }
                }
            }
        }
    }
    let allowed_vec: Vec<String> = allowed.into_iter().collect();

    // Write host manifest JSON to Pinako data dir
    let manifest = serde_json::json!({
        "name":            HOST_NAME,
        "description":     "Pinako MCP bridge — connects Pinako extension to AI clients",
        "path":            service_path.to_string_lossy(),
        "type":            "stdio",
        "allowed_origins": allowed_vec
    });
    std::fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&manifest).unwrap() + "\n",
    ).map_err(|e| format!("Failed to write native host manifest: {e}"))?;

    // Platform-specific registration
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let reg_path = format!(
            "Software\\Google\\Chrome\\NativeMessagingHosts\\{HOST_NAME}"
        );
        let (key, _) = hkcu
            .create_subkey(&reg_path)
            .map_err(|e| format!("Registry create_subkey failed: {e}"))?;
        key.set_value("", &manifest_path.to_string_lossy().as_ref())
            .map_err(|e| format!("Registry set_value failed: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        let nm_dirs = [
            home().join(".config").join("google-chrome").join("NativeMessagingHosts"),
            home().join(".config").join("chromium").join("NativeMessagingHosts"),
        ];
        let link_name = format!("{HOST_NAME}.json");
        for nm_dir in &nm_dirs {
            let _ = std::fs::create_dir_all(nm_dir);
            let link_path = nm_dir.join(&link_name);
            let _ = std::fs::remove_file(&link_path);
            let _ = std::os::unix::fs::symlink(&manifest_path, &link_path);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let nm_dirs = [
            home().join("Library").join("Application Support")
                  .join("Google").join("Chrome").join("NativeMessagingHosts"),
            home().join("Library").join("Application Support")
                  .join("Chromium").join("NativeMessagingHosts"),
        ];
        let link_name = format!("{HOST_NAME}.json");
        for nm_dir in &nm_dirs {
            let _ = std::fs::create_dir_all(nm_dir);
            let link_path = nm_dir.join(&link_name);
            let _ = std::fs::remove_file(&link_path);
            let _ = std::os::unix::fs::symlink(&manifest_path, &link_path);
        }
    }

    Ok(())
}

// ── Client configuration ──────────────────────────────────────────────────────

fn client_label(id: &str) -> &str {
    match id {
        "claude-code"    => "Claude Code",
        "claude-desktop" => "Claude Desktop",
        "cursor"         => "Cursor",
        "windsurf"       => "Windsurf",
        "antigravity"    => "Antigravity",
        "gemini-cli"     => "Gemini CLI",
        "cline"          => "Cline",
        "roo-code"       => "Roo Code",
        "zoo-code"       => "Zoo Code",
        "vscode"         => "VS Code",
        "continue"       => "Continue.dev",
        "codex"          => "ChatGPT-Codex",
        "grok"           => "Grok Build",
        "kimi-code"      => "Kimi Code",
        "openclaw"       => "OpenClaw",
        "hermes"         => "Hermes",
        other            => other,
    }
}

// Atomic write: several clients (Cline notably) watch their config file and
// can observe — and act on — a half-written file. Temp file in the same
// directory + rename is atomic on every platform we ship. A linked settings
// file stays a link, and a private one stays private.
fn write_text(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let is_link = std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink());
    let real = if is_link { path.canonicalize().unwrap_or_else(|_| path.to_path_buf()) } else { path.to_path_buf() };
    let tmp = real.with_extension("pinako-tmp");
    let written = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        #[cfg(unix)]
        if let Ok(meta) = std::fs::metadata(&real) {
            f.set_permissions(meta.permissions())?;
        }
        f.write_all(text.as_bytes())?;
        drop(f);
        std::fs::rename(&tmp, &real)
    })();
    written.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

fn write_json(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    let content = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    write_text(path, &(content + "\n"))
}

fn ensure_obj(v: &mut serde_json::Value, key: &str) {
    if !v[key].is_object() {
        v[key] = serde_json::json!({});
    }
}

/// Missing or empty → {} (create it). Anything we cannot read or parse → Err, and
/// leave it be: it holds the user's other servers and settings, and {} in its
/// place would silently destroy them. Mirrors readJson() in setup/configure.js.
fn read_json(path: &Path) -> Result<serde_json::Value, String> {
    let raw = read_settings(path)?.unwrap_or_default();
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    if raw.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| format!("{} exists but is not valid JSON ({e}) — refusing to overwrite it", path.display()))?;
    if !value.is_object() {
        return Err(format!("{} is not a settings file this installer knows — refusing to overwrite it", path.display()));
    }
    Ok(value)
}

// ── Claude Code ──────────────────────────────────────────────────────────────
// Claude Code reads MCP servers from ~/.claude.json (local + user scope) or a
// project-root .mcp.json — never from ~/.claude/settings.json, which only holds
// approval flags for .mcp.json servers. Installers wrote settings.json up to
// 2026-07-23; those entries were silently ignored. Prefer the documented CLI,
// which owns the file's schema and locking; merge directly only as a fallback.
// Mirrors the writer in setup/configure.js.

fn run_claude_cli(args: &[&str]) -> bool {
    // Windows resolves the `claude.cmd` npm shim only through a shell.
    #[cfg(target_os = "windows")]
    let out = std::process::Command::new(windows_cmd())
        .arg("/c")
        .arg("claude")
        .args(args)
        .output();
    #[cfg(not(target_os = "windows"))]
    let out = std::process::Command::new("claude").args(args).output();

    matches!(out, Ok(o) if o.status.success())
}

fn configure_claude_code(home: &Path) -> Result<(), String> {
    let mcp_url = mcp_url_get();
    // `claude mcp add` errors when the name is taken; a missing entry makes
    // remove fail harmlessly, so its status is deliberately ignored.
    for k in LEGACY_SERVER_KEYS.iter().copied().chain([SERVER_KEY]) {
        run_claude_cli(&["mcp", "remove", k, "--scope", "user"]);
    }
    let added = run_claude_cli(&[
        "mcp", "add", "--scope", "user", "--transport", "http", SERVER_KEY, mcp_url.as_str(),
    ]);

    if !added {
        let path = home.join(".claude.json");
        let mut cfg = read_json(&path)?;
        ensure_obj(&mut cfg, "mcpServers");
        put_server_entry(&mut cfg["mcpServers"], serde_json::json!({ "type": "http", "url": mcp_url }));
        write_json(&path, &cfg)?;
    }

    prune_stale_claude_settings_entry(home);
    Ok(())
}

/// Drop the entry earlier installers wrote to the file Claude Code ignores.
fn prune_stale_claude_settings_entry(home: &Path) {
    let path = home.join(".claude").join("settings.json");
    // An unparseable settings.json is the user's business, not ours.
    let Ok(mut cfg) = read_json(&path) else { return };
    let ours: Vec<&str> = LEGACY_SERVER_KEYS.iter().copied().chain([SERVER_KEY]).collect();
    if !ours.iter().any(|k| cfg["mcpServers"][*k].is_object()) {
        return;
    }
    if let Some(servers) = cfg["mcpServers"].as_object_mut() {
        for k in &ours {
            servers.remove(*k);
        }
        if servers.is_empty() {
            if let Some(root) = cfg.as_object_mut() {
                root.remove("mcpServers");
            }
        }
    }
    let _ = write_json(&path, &cfg);
}

// ── Antigravity ──────────────────────────────────────────────────────────────
// Global MCP config is ~/.gemini/config/mcp_config.json; current builds migrate
// the old per-tool ~/.gemini/antigravity path forward. HTTP entries use
// `serverUrl` — `url` and `httpUrl` are explicitly unsupported.

fn write_antigravity_config(path: &Path) -> Result<(), String> {
    let mcp_url = mcp_url_get();
    let mut cfg = read_json(path)?;
    ensure_obj(&mut cfg, "mcpServers");
    put_server_entry(&mut cfg["mcpServers"], serde_json::json!({ "serverUrl": mcp_url }));
    write_json(path, &cfg)
}

fn configure_client(id: &str, home: &Path, appdata: &Path) -> Result<(), String> {
    let mcp_url = mcp_url_get();
    match id {
        "claude-code" => configure_claude_code(home),
        "claude-desktop" => {
            // Only the file it reads: a new one in a home read earlier would
            // hide the settings that are there.
            let files = claude_desktop_files(appdata);
            let file = files.iter().find(|f| f.exists()).or(files.first())
                .ok_or("its settings could not be found")?;
            write_claude_desktop_config(file)
        }
        "cursor" => {
            let path = home.join(".cursor").join("mcp.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcpServers");
            put_server_entry(&mut cfg["mcpServers"], serde_json::json!({ "url": mcp_url }));
            write_json(&path, &cfg)
        }
        "windsurf" => {
            let path = home.join(".codeium").join("windsurf").join("mcp_config.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcpServers");
            put_server_entry(&mut cfg["mcpServers"], serde_json::json!({ "url": mcp_url }));
            write_json(&path, &cfg)
        }
        "antigravity" => {
            write_antigravity_config(
                &home.join(".gemini").join("config").join("mcp_config.json"))?;
            // Refresh the pre-migration per-tool path too, but only when it
            // already exists — creating it on a current build would leave an
            // orphan file that nothing reads.
            let legacy = home.join(".gemini").join("antigravity").join("mcp_config.json");
            if legacy.exists() {
                write_antigravity_config(&legacy)?;
            }
            Ok(())
        }
        "cline" => {
            // `type` is load-bearing: omitting it selects Cline's legacy SSE
            // transport — wrong protocol for our streamable-HTTP endpoint.
            // Cline 4.1.x A/B-tests two bundles per window that read
            // DIFFERENT paths (legacy → globalStorage, next/SDK → the
            // ~/.cline file shared with the Cline CLI and JetBrains); the
            // flag is remote and can flip on any reload, so write both.
            let entry = serde_json::json!({
                "type": "streamableHttp",
                "url": mcp_url, "disabled": false, "autoApprove": READ_ONLY_TOOLS
            });
            let paths = [
                appdata
                    .join("Code").join("User").join("globalStorage")
                    .join("saoudrizwan.claude-dev").join("settings")
                    .join("cline_mcp_settings.json"),
                home.join(".cline").join("data").join("settings")
                    .join("cline_mcp_settings.json"),
            ];
            for path in &paths {
                let mut cfg = read_json(path)?;
                ensure_obj(&mut cfg, "mcpServers");
                put_server_entry(&mut cfg["mcpServers"], entry.clone());
                write_json(path, &cfg)?;
            }
            Ok(())
        }
        // Roo Code (discontinued 2026-05-15; kept for existing installs) and
        // its successor fork Zoo Code share a schema: an explicit hyphenated
        // `type` is REQUIRED for url servers (Roo throws without it), and the
        // auto-approve field is `alwaysAllow`, NOT Cline's `autoApprove`.
        "roo-code" => {
            let path = appdata
                .join("Code").join("User").join("globalStorage")
                .join("rooveterinaryinc.roo-cline").join("settings")
                .join("mcp_settings.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcpServers");
            put_server_entry(&mut cfg["mcpServers"], serde_json::json!({
                "type": "streamable-http",
                "url": mcp_url, "disabled": false, "alwaysAllow": READ_ONLY_TOOLS
            }));
            write_json(&path, &cfg)
        }
        "zoo-code" => {
            let path = appdata
                .join("Code").join("User").join("globalStorage")
                .join("zoocodeorganization.zoo-code").join("settings")
                .join("mcp_settings.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcpServers");
            put_server_entry(&mut cfg["mcpServers"], serde_json::json!({
                "type": "streamable-http",
                "url": mcp_url, "disabled": false, "alwaysAllow": READ_ONLY_TOOLS
            }));
            write_json(&path, &cfg)
        }
        "vscode" => {
            // Prefer `code --add-mcp`: it writes to the ACTIVE profile (a
            // file written to User/mcp.json is invisible to users running a
            // named profile) and lets VS Code own its JSONC parsing. Fallback
            // merges the default profile's mcp.json — top-level key is
            // `servers`, NOT `mcpServers`.
            let path = appdata.join("Code").join("User").join("mcp.json");
            if run_code_add_mcp() {
                // The CLI cannot remove a server, so an older bridge's lowercase
                // entry in the default profile would sit beside ours.
                prune_legacy_keys(&path, "servers");
                return Ok(());
            }
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "servers");
            put_server_entry(&mut cfg["servers"], serde_json::json!({ "type": "http", "url": mcp_url }));
            write_json(&path, &cfg)
        }
        "gemini-cli" => {
            // ~/.gemini/settings.json is Gemini CLI's main settings file
            // (auth, prefs) — strict read so a corrupt file is refused.
            // Streamable HTTP uses `httpUrl` (`url` means SSE here, and
            // Antigravity's `serverUrl` file does not serve this CLI).
            let path = home.join(".gemini").join("settings.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcpServers");
            put_server_entry(&mut cfg["mcpServers"], serde_json::json!({ "httpUrl": mcp_url }));
            write_json(&path, &cfg)
        }
        "grok" => {
            // Same [mcp_servers.Pinako] TOML shape as Codex; `enabled = true`
            // matches the bundled docs' convention for url-form servers.
            upsert_pinako_toml_table(
                &grok_home().join("config.toml"),
                &[&format!("url = \"{mcp_url}\""), "enabled = true"])
        }
        "kimi-code" => {
            // Dedicated mcp.json (Claude-Desktop-compatible shape); a bare
            // `url` with no `transport` key is treated as streamable HTTP.
            let path = kimi_code_home().join("mcp.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcpServers");
            put_server_entry(&mut cfg["mcpServers"], serde_json::json!({ "url": mcp_url }));
            write_json(&path, &cfg)
        }
        "openclaw" => {
            // openclaw.json is the MAIN gateway config (channels, auth,
            // plugins, agents) — strict read so a corrupt file is refused,
            // never replaced. Transport is NOT inferred from `url` here;
            // "streamable-http" must be explicit.
            let path = openclaw_home().join("openclaw.json");
            let mut cfg = read_json(&path)?;
            ensure_obj(&mut cfg, "mcp");
            if !cfg["mcp"]["servers"].is_object() {
                cfg["mcp"]["servers"] = serde_json::json!({});
            }
            put_server_entry(&mut cfg["mcp"]["servers"], serde_json::json!({
                "url": mcp_url, "transport": "streamable-http", "enabled": true
            }));
            write_json(&path, &cfg)
        }
        "hermes" => upsert_hermes_yaml(&hermes_home().join("config.yaml")),
        "continue" => {
            // Standalone MCP block file the IDE extensions auto-discover. We
            // own this file outright, so a plain overwrite is idempotent and
            // can never clobber the user's config.yaml. (The previous writer
            // targeted config.json's experimental key, which Continue ignores
            // once config.yaml exists — a silent no-op in practice. Continue
            // itself is frozen upstream: acquired by Cursor, final 2.0.0.)
            let path = home.join(".continue").join("mcpServers").join("pinako.yaml");
            let yaml = format!(
                "name: Pinako\nversion: 0.0.1\nschema: v1\nmcpServers:\n  - name: Pinako\n    type: streamable-http\n    url: {mcp_url}\n"
            );
            write_text(&path, &yaml)
        }
        "codex" => {
            upsert_pinako_toml_table(
                &home.join(".codex").join("config.toml"),
                &[&format!("url = \"{mcp_url}\""), "startup_timeout_sec = 20"])
        }
        other => Err(format!("Unknown client id: {other}")),
    }
}

// ── Codex TOML config ──────────────────────────────────────────────────────────
// Codex stores MCP servers in ~/.codex/config.toml, shared by the CLI, the IDE
// extension, and the desktop app. The file is usually hand-maintained (model
// prefs, plugins, other MCP servers, comments), so we do a format-preserving
// targeted edit — rewrite ONLY the [mcp_servers.Pinako] table (and any of its
// sub-tables) and leave every other byte untouched. Mirrors the JS writer in
// pinako-mcp/setup/configure.js. A `url` field makes Codex treat it as a
// streamable-HTTP server automatically; no experimental flag is written (an
// unrecognized key would break Codex's --strict-config).

fn pinako_table() -> String {
    format!("mcp_servers.{SERVER_KEY}")
}

fn strip_toml_table(toml: &str, key: &str) -> String {
    let nl = if toml.contains("\r\n") { "\r\n" } else { "\n" };
    let mut out: Vec<&str> = Vec::new();
    let mut skipping = false;
    for (line, in_string) in toml.lines().zip(toml_string_lines(toml)) {
        if let Some(name) = toml_header(line).filter(|_| !in_string) {
            skipping = name.len() > 1 && name[0] == "mcp_servers" && name[1] == key;
            if skipping { continue; } // drop the table header itself
        }
        if skipping { continue; }     // drop lines belonging to the skipped table
        out.push(line);
    }
    out.join(nl)
}

/// Drop any prior pinako table (idempotent re-install), then append a fresh
/// canonical block with the given body lines. Shared by Codex and Grok Build.
fn upsert_pinako_toml_table(path: &Path, body_lines: &[&str]) -> Result<(), String> {
    let existing = read_settings(path)?.unwrap_or_default();
    if toml_inline_entry(&existing) {
        return Err(format!("{} already has a Pinako entry in a form this installer does not edit", path.display()));
    }
    if toml_inline_map(&existing) {
        return Err(format!("{} lists its servers in a form this installer does not edit", path.display()));
    }
    let nl = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let table = pinako_table();
    let mut stripped = existing;
    for key in [SERVER_KEY].iter().chain(LEGACY_SERVER_KEYS) {
        stripped = strip_toml_table(&stripped, key);
    }
    let stripped = stripped.trim_end();
    let block = format!("[{table}]{nl}{}", body_lines.join(nl));
    let next = if stripped.is_empty() {
        format!("{block}{nl}")
    } else {
        format!("{stripped}{nl}{nl}{block}{nl}")
    };
    write_text(path, &next)
}

/// `code --add-mcp '<json>'` upserts into the active VS Code profile's
/// mcp.json. Same .cmd-shim spawn rules as the claude CLI.
fn run_code_add_mcp() -> bool {
    let mcp_url = mcp_url_get();
    let entry = serde_json::json!({ "name": SERVER_KEY, "type": "http", "url": mcp_url })
        .to_string();
    #[cfg(target_os = "windows")]
    let out = std::process::Command::new(windows_cmd())
        .args(["/c", "code", "--add-mcp", &entry])
        .output();
    #[cfg(not(target_os = "windows"))]
    let out = std::process::Command::new("code")
        .args(["--add-mcp", &entry])
        .output();
    matches!(out, Ok(o) if o.status.success())
}

// ── Hermes YAML (textual surgery) ────────────────────────────────────────────
// Hermes config is a large user-owned YAML we must not re-serialize (comments,
// anchors, _config_version). Three recognized cases, mirroring the JS writer:
// no `mcp_servers:` key → append block at EOF; a bare `mcp_servers:` (or
// `mcp_servers: {}`) line → replace any existing pinako child, insert ours
// matching the block's existing child indent; anything else → refuse with a
// manual hint. YAML forbids tabs in indentation, so space-math is safe.

fn upsert_hermes_yaml(path: &Path) -> Result<(), String> {
    let mcp_url = mcp_url_get();
    let text = read_settings(path)?.unwrap_or_default();
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<String> = if text.is_empty() {
        Vec::new()
    } else {
        text.split(['\n']).map(|l| l.trim_end_matches('\r').to_string()).collect()
    };

    // Matches `mcp_servers:` / `mcp_servers: {}`, optionally comment-trailed —
    // the JS writer's /^mcp_servers:\s*(\{\s*\}\s*)?(#.*)?$/ equivalent.
    let is_open_header = |l: &str| -> bool {
        let Some(rest) = l.strip_prefix("mcp_servers:") else { return false };
        let no_comment = rest.split('#').next().unwrap_or("").trim();
        no_comment.is_empty() || no_comment.replace(' ', "") == "{}"
    };

    let idx = lines.iter().position(|l| is_open_header(l));
    let Some(idx) = idx else {
        if lines.iter().any(|l| l.starts_with("mcp_servers:")) {
            return Err(format!(
                "config.yaml declares mcp_servers in a format this installer does not edit — \
                 add this entry manually: mcp_servers: {{ {SERVER_KEY}: {{ url: \"{mcp_url}\" }} }}"));
        }
        let block = format!(
            "mcp_servers:{nl}  {SERVER_KEY}:{nl}    url: \"{mcp_url}\"{nl}    enabled: true{nl}");
        let base = text.trim_end();
        let next = if base.is_empty() {
            block
        } else {
            format!("{base}{nl}{nl}{block}")
        };
        return write_text(path, &next);
    };

    let mut lines = lines;
    // Normalize `mcp_servers: {}` into an open block.
    if lines[idx].contains('{') {
        lines[idx] = "mcp_servers:".to_string();
    }

    // The block runs until the next non-blank line at column 0.
    let mut end = idx + 1;
    while end < lines.len() {
        let l = &lines[end];
        if !l.is_empty() && !l.starts_with(' ') { break; }
        end += 1;
    }

    // Siblings must share indentation — reuse the block's existing indent.
    let indent: String = lines[idx + 1..end].iter()
        .find(|l| !l.trim().is_empty())
        .map(|l| l.chars().take_while(|c| *c == ' ').collect())
        .unwrap_or_else(|| "  ".to_string());

    // Drop any existing Pinako child, under the current or a pre-rename key
    // (its header + every deeper line).
    let headers: Vec<String> = LEGACY_SERVER_KEYS.iter().copied().chain([SERVER_KEY])
        .map(|k| format!("{indent}{k}:")).collect();
    let mut kept: Vec<String> = Vec::new();
    let mut skipping = false;
    for l in &lines[idx + 1..end] {
        let after = headers.iter()
            .find_map(|h| l.strip_prefix(h.as_str()))
            .map(str::trim);
        if matches!(after, Some(rest) if rest.is_empty() || rest.starts_with('#')) {
            skipping = true;
            continue;
        }
        if skipping {
            let line_indent = l.chars().take_while(|c| *c == ' ').count();
            if l.trim().is_empty() || line_indent > indent.len() { continue; }
            skipping = false;
        }
        kept.push(l.clone());
    }

    let child_indent = format!("{indent}{indent}");
    let mut next_lines: Vec<String> = lines[..idx + 1].to_vec();
    next_lines.push(format!("{indent}{SERVER_KEY}:"));
    next_lines.push(format!("{child_indent}url: \"{mcp_url}\""));
    next_lines.push(format!("{child_indent}enabled: true"));
    next_lines.extend(kept);
    next_lines.extend_from_slice(&lines[end..]);

    let next = format!("{}{nl}", next_lines.join(nl).trim_end());
    write_text(path, &next)
}

// ── Programs started by name (Windows) ───────────────────────────────────────
// The installer is usually started from Downloads, where any web page can leave
// a file. Two lookups would find one there (both shown by experiment,
// 2026-12-13):
// - Rust's own search for a bare "cmd" looks in the installer's OWN folder
//   before System32, so a cmd.exe left beside the installer would run. Hence
//   `windows_cmd()`: cmd by its full path, never by name.
// - cmd looks for what it is asked to run ("claude", "code") in the CURRENT
//   folder first, which is Downloads when the installer is opened from there.
//   `NoDefaultCurrentDirectoryInExePath` is Windows's own switch for "never the
//   current folder"; every program started from here inherits it.
// The text installer does the same (setup/main.js, update/authenticode.js).

#[cfg(target_os = "windows")]
fn windows_cmd() -> PathBuf {
    let root = ["SystemRoot", "windir"]
        .iter()
        .filter_map(|name| std::env::var_os(name))
        .map(PathBuf::from)
        .find(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32").join("cmd.exe")
}

#[cfg(target_os = "windows")]
fn never_the_current_folder() {
    std::env::set_var("NoDefaultCurrentDirectoryInExePath", "1");
}

// ── DLL search path (Windows) ────────────────────────────────────────────────
// `/DEPENDENTLOADFLAG:0x800` in build.rs restricts static imports loaded before
// `main` to System32. DLLs loaded dynamically after startup without a full path
// (such as delay-loaded `version.dll` or `PROPSYS.dll`) still search the
// installer's own folder unless the process default DLL directories are also
// locked to System32.

#[cfg(target_os = "windows")]
const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x0000_0800;

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn SetDefaultDllDirectories(directory_flags: u32) -> i32;
}

#[cfg(target_os = "windows")]
fn only_system32_dlls() {
    // SAFETY: SetDefaultDllDirectories accepts a LOAD_LIBRARY_SEARCH_* bitmask
    // and updates the process-wide default DLL search path; no pointers cross
    // the FFI boundary.
    let ok = unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) };
    assert!(
        ok != 0,
        "SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) failed: {}",
        std::io::Error::last_os_error()
    );
}

// ── Entry point ───────────────────────────────────────────────────────────────

fn main() {
    // First, before any DLL is loaded dynamically or any program is started.
    #[cfg(target_os = "windows")]
    {
        only_system32_dlls();
        never_the_current_folder();
    }

    tauri::Builder::default()
        .on_window_event(|_, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !ACTIVITY.request_close() { api.prevent_close(); }
            }
        })
        .invoke_handler(tauri::generate_handler![
            detect_clients,
            install,
            connect,
            open_url,
            quit,
            mcp_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pinako installer");
}

#[cfg(test)]
mod activity_tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn independent_installers_cannot_overlap_and_a_closed_handle_is_reusable() {
        let dir = std::env::temp_dir().join(format!("pinako-lock-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let first = installer_lock(&dir).unwrap();
        assert!(installer_lock(&dir).is_err());
        drop(first);
        drop(installer_lock(&dir).unwrap());
        std::fs::remove_file(dir.join(".installer.lock")).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    // Use a fresh process: no real profile or service can be read even if
    // the lock check regresses and the command reaches its token lookup.
    #[cfg(windows)]
    #[test]
    fn another_installer_also_blocks_connect_more_apps() {
        const CHILD: &str = "PINAKO_CONNECT_LOCK_TEST";
        if std::env::var_os(CHILD).is_some() {
            let _held = installer_lock(&pinako_dir()).unwrap();
            let messages = tauri::async_runtime::block_on(connect(Vec::new()));
            assert!(messages[0].contains("already in progress"), "{messages:?}");
            return;
        }
        let home = std::env::temp_dir().join(format!("pinako-connect-{}", std::process::id()));
        std::fs::create_dir(&home).unwrap();
        std::fs::create_dir(home.join("Pinako")).unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["activity_tests::another_installer_also_blocks_connect_more_apps", "--exact"])
            .env(CHILD, "1").env("APPDATA", &home).env("LOCALAPPDATA", &home)
            .env("USERPROFILE", &home).env("HOME", &home)
            .status().unwrap();
        std::fs::remove_dir_all(home).unwrap();
        assert!(status.success());
    }

    #[test]
    fn work_excludes_duplicate_work_and_closing_until_done() {
        let activity = InstallerActivity::new();
        let guard = activity.begin().unwrap();
        assert!(activity.begin().is_none());
        assert!(!activity.request_close());
        drop(guard);
        assert!(activity.begin().is_some());
        assert!(activity.request_close());
        assert!(activity.begin().is_none());
    }

    #[test]
    fn a_close_request_wins_over_work_that_has_not_started() {
        let activity = InstallerActivity::new();
        assert!(activity.request_close());
        assert!(activity.begin().is_none());
        assert!(activity.request_close());
    }
}

#[cfg(all(test, target_os = "windows"))]
mod lookup_tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn cmd_is_named_by_its_full_path() {
        let cmd = windows_cmd();
        assert!(cmd.is_absolute() && cmd.is_file(), "{}", cmd.display());
        // A regression guard: no program is started by the bare name.
        for (file, text) in [("main.rs", include_str!("main.rs")), ("replace.rs", include_str!("replace.rs"))] {
            for name in ["cmd", "powershell", "reg", "where"] {
                let bare = format!("Command::new(\"{name}\")");
                assert!(!text.contains(&bare), "{file} starts {name} by its bare name");
            }
        }
    }

    // What a web page could leave in Downloads: a claude.cmd that cmd would find
    // in the current folder before the real one.
    #[test]
    fn a_planted_program_in_the_current_folder_is_not_run() {
        let dir = std::env::temp_dir().join(format!("pinako-lookup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("pinako-lookup-probe.cmd"), "@echo PLANTED-RAN\r\n").unwrap();
        let run = |switch_on: bool| {
            let mut c = Command::new(windows_cmd());
            c.args(["/c", "pinako-lookup-probe"]).current_dir(&dir);
            if !switch_on { c.env_remove("NoDefaultCurrentDirectoryInExePath"); }
            String::from_utf8_lossy(&c.output().unwrap().stdout).contains("PLANTED-RAN")
        };
        // Without the switch the planted file runs: the hole this test is about.
        assert!(run(false), "the test cannot show the hole on this computer");
        // Some computers have the switch on for everything; take it away so
        // only the installer's own call can turn it on.
        std::env::remove_var("NoDefaultCurrentDirectoryInExePath");
        never_the_current_folder();
        assert!(!run(true), "a program in the current folder ran with the switch on");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_env = "msvc")]
    fn pe_dependent_load_flags(bytes: &[u8]) -> Result<u16, String> {
        let u16_at = |off: usize| -> Result<u16, String> {
            let b = bytes.get(off..off + 2).ok_or("truncated PE (u16)")?;
            Ok(u16::from_le_bytes([b[0], b[1]]))
        };
        let u32_at = |off: usize| -> Result<u32, String> {
            let b = bytes.get(off..off + 4).ok_or("truncated PE (u32)")?;
            Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        };
        if bytes.get(0..2) != Some(b"MZ") {
            return Err("missing MZ header".into());
        }
        let pe = u32_at(0x3c)? as usize;
        if bytes.get(pe..pe + 4) != Some(b"PE\0\0") {
            return Err("missing PE signature".into());
        }
        let num_sections = u16_at(pe + 6)? as usize;
        let opt_size = u16_at(pe + 20)? as usize;
        let opt = pe + 24;
        let magic = u16_at(opt)?;
        let (rva_count_off, data_dirs_off, dep_flags_off) = match magic {
            0x020b => (opt + 108, opt + 112, 0x4eusize), // PE32+ (64-bit)
            0x010b => (opt + 92, opt + 96, 0x36usize),   // PE32 (32-bit)
            other => return Err(format!("unexpected PE optional header magic 0x{other:04x}")),
        };
        if u32_at(rva_count_off)? <= 10 {
            return Err("PE has no load config data directory".into());
        }
        let load_cfg_rva = u32_at(data_dirs_off + 10 * 8)?;
        if load_cfg_rva == 0 {
            return Err("PE load config RVA is 0".into());
        }
        let sections = opt + opt_size;
        let mut load_cfg_off = None;
        for i in 0..num_sections {
            let sh = sections + i * 40;
            let vaddr = u32_at(sh + 12)?;
            let raw_size = u32_at(sh + 16)?;
            let raw_ptr = u32_at(sh + 20)?;
            if load_cfg_rva >= vaddr && (load_cfg_rva - vaddr) < raw_size {
                load_cfg_off = Some((raw_ptr + (load_cfg_rva - vaddr)) as usize);
                break;
            }
        }
        let off = load_cfg_off.ok_or("load config RVA not mapped to any section")?;
        let cfg_size = u32_at(off)? as usize;
        if cfg_size < dep_flags_off + 2 {
            return Err(format!("load config too small ({cfg_size} bytes) for DependentLoadFlags"));
        }
        u16_at(off + dep_flags_off)
    }

    #[cfg(target_env = "msvc")]
    #[test]
    fn dependent_load_flags_lock_static_imports_to_system32() {
        let exe = std::env::current_exe().unwrap();
        let bytes = std::fs::read(&exe).unwrap();
        let flags = pe_dependent_load_flags(&bytes).expect("could not read PE load config");
        assert_eq!(
            flags,
            LOAD_LIBRARY_SEARCH_SYSTEM32 as u16,
            "expected DependentLoadFlags=0x0800 in {}, got 0x{flags:04x}",
            exe.display()
        );
        // Ensure build.rs applies the flag to the installer binary, not only tests.
        let build_rs = include_str!("../build.rs");
        assert!(
            build_rs.contains("cargo:rustc-link-arg=/DEPENDENTLOADFLAG:0x800"),
            "build.rs must pass /DEPENDENTLOADFLAG:0x800 to binary targets"
        );
    }

    #[test]
    fn main_locks_dll_and_exe_search_before_tauri() {
        let src = include_str!("main.rs");
        let after_sig = src.split_once("\nfn main()").expect("fn main() missing").1;
        let body_end = after_sig.find("\n}").expect("end of fn main() missing");
        let code: String = after_sig[..body_end]
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        let tauri_pos = code.find("tauri::Builder").expect("tauri::Builder missing in main");
        let dll_pos = code
            .find("only_system32_dlls();")
            .expect("main does not call only_system32_dlls()");
        let cwd_pos = code
            .find("never_the_current_folder();")
            .expect("main does not call never_the_current_folder()");
        assert!(dll_pos < tauri_pos, "only_system32_dlls() must run before tauri::Builder");
        assert!(cwd_pos < tauri_pos, "never_the_current_folder() must run before tauri::Builder");
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryW(name: *const u16) -> *mut std::ffi::c_void;
        fn FreeLibrary(module: *mut std::ffi::c_void) -> i32;
        fn GetModuleFileNameW(module: *mut std::ffi::c_void, buf: *mut u16, size: u32) -> u32;
        fn SetErrorMode(mode: u32) -> u32;
    }

    fn try_load_dll(name: &str) -> Result<String, i32> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: wide is NUL-terminated; any non-null handle is freed before returning.
        unsafe {
            let h = LoadLibraryW(wide.as_ptr());
            if h.is_null() {
                return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
            }
            let mut buf = vec![0u16; 32768];
            let len = GetModuleFileNameW(h, buf.as_mut_ptr(), buf.len() as u32) as usize;
            FreeLibrary(h);
            Ok(String::from_utf16_lossy(&buf[..len]))
        }
    }

    // Helper invoked in a child copy of the test binary so SetDefaultDllDirectories
    // does not mutate the parent test runner's process-wide DLL search path.
    #[test]
    fn dll_load_probe() {
        let Ok(mode) = std::env::var("PINAKO_DLL_PROBE") else { return };
        // Suppress Windows's modal "Bad Image" popup when LoadLibraryW hits junk bytes.
        // SAFETY: SetErrorMode takes a plain bitmask (SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX).
        unsafe { SetErrorMode(0x0003); }
        if mode == "after" {
            only_system32_dlls();
        }
        let app = try_load_dll("pinako-dll-probe-app.dll");
        let cwd = try_load_dll("pinako-dll-probe-cwd.dll");
        let ver = try_load_dll("version.dll");
        let fmt = |r: Result<String, i32>| match r {
            Ok(p) => format!("ok:{p}"),
            Err(e) => format!("err:{e}"),
        };
        println!("PROBE app={} cwd={} ver={}", fmt(app), fmt(cwd), fmt(ver));
    }

    // What a web page could leave in Downloads: a DLL beside the installer (or
    // in the current folder) loaded dynamically via LoadLibrary without a path.
    #[test]
    fn a_planted_dll_is_not_loaded_from_the_app_or_current_folder() {
        const ERROR_MOD_NOT_FOUND: i32 = 126;
        const ERROR_BAD_EXE_FORMAT: i32 = 193;

        let root = std::env::temp_dir().join(format!("pinako-dll-lookup-{}", std::process::id()));
        let app_dir = root.join("app");
        let cwd_dir = root.join("cwd");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&app_dir).unwrap();
        std::fs::create_dir_all(&cwd_dir).unwrap();

        let exe = app_dir.join("probe.exe");
        std::fs::copy(std::env::current_exe().unwrap(), &exe).unwrap();
        let junk = b"JUNK\0\x01\x02\x03";
        std::fs::write(app_dir.join("pinako-dll-probe-app.dll"), junk).unwrap();
        std::fs::write(app_dir.join("version.dll"), junk).unwrap();
        std::fs::write(cwd_dir.join("pinako-dll-probe-cwd.dll"), junk).unwrap();

        let run_probe = |mode: &str| -> String {
            let out = Command::new(&exe)
                .args(["lookup_tests::dll_load_probe", "--exact", "--nocapture"])
                .current_dir(&cwd_dir)
                .env("PINAKO_DLL_PROBE", mode)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "probe ({mode}) failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let stdout = String::from_utf8_lossy(&out.stdout);
            stdout
                .lines()
                .find(|l| l.starts_with("PROBE "))
                .unwrap_or_else(|| panic!("missing PROBE line in:\n{stdout}"))
                .to_string()
        };

        // Without only_system32_dlls(), Windows opens the planted files (bad image).
        let before = run_probe("before");
        assert!(
            before.contains(&format!("app=err:{ERROR_BAD_EXE_FORMAT}")),
            "before-fix probe did not hit planted app-dir DLL: {before}"
        );
        assert!(
            before.contains(&format!("cwd=err:{ERROR_BAD_EXE_FORMAT}")),
            "before-fix probe did not hit planted cwd DLL: {before}"
        );
        assert!(
            before.contains(&format!("ver=err:{ERROR_BAD_EXE_FORMAT}")),
            "before-fix probe did not hit planted version.dll: {before}"
        );

        // With only_system32_dlls(), planted files in app dir and cwd are skipped
        // and version.dll resolves from System32.
        let after = run_probe("after");
        assert!(
            after.contains(&format!("app=err:{ERROR_MOD_NOT_FOUND}")),
            "after-fix probe still opened planted app-dir DLL: {after}"
        );
        assert!(
            after.contains(&format!("cwd=err:{ERROR_MOD_NOT_FOUND}")),
            "after-fix probe still opened planted cwd DLL: {after}"
        );
        let ver_path = after
            .split("ver=ok:")
            .nth(1)
            .unwrap_or_else(|| panic!("after-fix probe did not load System32 version.dll: {after}"));
        assert!(
            ver_path.to_ascii_lowercase().contains("\\system32\\version.dll"),
            "version.dll did not come from System32: {ver_path}"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
