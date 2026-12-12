mod cli;
mod config;
mod consumable_data;
mod export;
mod file_io;
mod forever_data;
mod formatter;
mod log_data;
mod log_parser;
mod parser;
mod raid_data;
mod theme;
mod ui;
mod update;
mod viewer;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use rune::{AppHandle, AppSpec, Color, Cx, El, Key, KeyEvent, Tx, col, el, row};

use crate::export::{BatchExportResult, DoneInfo, ExportOptions};
use crate::file_io::{load_file, pick_file_options};
use crate::theme::srgb;
use crate::ui::{bold, txt};

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // Quick benchmark mode: `combat-scribe --bench <file>`
    if args.len() >= 3 && args[1] == "--bench" {
        cli::run_bench(&args[2]);
        return;
    }

    // Debug session detection: `combat-scribe --debug-sessions <file>`
    if args.len() >= 3 && args[1] == "--debug-sessions" {
        cli::run_debug_sessions(&args[2]);
        return;
    }

    // Debug wipe detection: `combat-scribe --debug-wipes <file> [session#]`
    if args.len() >= 3 && args[1] == "--debug-wipes" {
        let session_num = args.get(3).and_then(|s| s.parse::<usize>().ok());
        cli::run_debug_wipes(&args[2], session_num);
        return;
    }

    // Batch export: `combat-scribe --export <file> [output_dir] [--zero]`
    if args.len() >= 3 && args[1] == "--export" {
        let zero = args.iter().any(|a| a == "--zero");
        let output_dir = args.get(3).and_then(|a| {
            if a.starts_with('-') {
                None
            } else {
                Some(a.as_str())
            }
        });
        cli::run_export(&args[2], output_dir, zero);
        return;
    }

    // If a file path is passed as the first argument, load it immediately
    let initial_file: Option<PathBuf> = if args.len() >= 2 && !args[1].starts_with('-') {
        Some(PathBuf::from(&args[1]))
    } else {
        None
    };
    // Everything else goes to Rune (its headless `--snap`/`--tree` tooling in debug builds).
    let rune_args: Vec<String> = args
        .iter()
        .skip(1 + usize::from(initial_file.is_some()))
        .cloned()
        .collect();

    let spec = AppSpec {
        on_key: Some(App::on_key),
        min_size: Some((800.0, 500.0)),
        ..AppSpec::new(
            "WoW Log Viewer",
            (1200.0, 800.0),
            App::new_unbound,
            App::view,
        )
    };
    let app = rune::App::new(spec).args(rune_args);
    let handle = app.handle();
    app.init(move || {
        let mut app = App::new_unbound();
        app.handle = Some(handle.clone());
        // Always check for updates on startup (runs in background)
        app.spawn(update::check_for_update, Message::UpdateCheckResult);
        if let Some(path) = initial_file {
            handle.update(move |s: &mut App, tx| s.update(Message::FileSelected(Some(path)), tx));
        }
        app
    })
    .run();
}

// ── Application State ───────────────────────────────────────────────────────

#[derive(Debug)]
enum AppState {
    /// No data loaded — shows welcome screen with Load button.
    Empty,
    /// Loading/parsing a file or switching sessions.
    Loading,
    /// Viewing parsed log data.
    Viewing(Box<viewer::ViewerState>),
    /// Error occurred.
    Error(String),
}

#[allow(clippy::struct_excessive_bools)] // export options are independent toggles
pub struct App {
    state: AppState,
    config: config::AppConfig,
    file_path: Option<PathBuf>,
    file_name: String,
    lines: Arc<Vec<String>>,
    sessions: Vec<parser::Session>,
    session_names: Vec<String>,
    selected_session: Option<String>,

    // Loading indicator
    loading_phase: &'static str,

    // Export options
    create_zip: bool,
    zero_log: bool,
    rename_output: bool,
    export_all: bool,

    // Export modal
    show_export_modal: bool,
    export_result: Option<Result<DoneInfo, String>>,
    batch_export_result: Option<Result<BatchExportResult, String>>,
    /// An export is running; Export/Retry are disabled until it reports back.
    exporting: bool,

    // Update notification
    update_available: Option<update::NewRelease>,

    /// Delivers background-thread results back to the UI thread.
    handle: Option<AppHandle<App>>,
    /// Key of the open dropdown, if any (see `ui::dropdown`).
    pub open_select: Option<String>,
    /// Key of the hovered tooltip trigger, if any (see `ui::tooltip`).
    pub hover_tip: Option<String>,
}

impl App {
    /// Initial state, before the `AppHandle` is attached.
    fn new_unbound() -> Self {
        Self {
            state: AppState::Empty,
            config: config::AppConfig::load(),
            file_path: None,
            file_name: String::new(),
            lines: Arc::new(Vec::new()),
            sessions: Vec::new(),
            session_names: Vec::new(),
            selected_session: None,
            loading_phase: "",
            create_zip: true,
            zero_log: false,
            rename_output: true,
            export_all: false,
            show_export_modal: false,
            export_result: None,
            batch_export_result: None,
            exporting: false,
            update_available: None,
            handle: None,
            open_select: None,
            hover_tip: None,
        }
    }

    /// Run `work` on a background thread and feed its result back as a message
    /// on the UI thread.
    fn spawn<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
        done: fn(T) -> Message,
    ) {
        let Some(handle) = self.handle.clone() else {
            return; // headless tests without a handle: nothing to deliver to
        };
        std::thread::spawn(move || {
            let result = work();
            handle.update(move |s: &mut App, tx| s.update(done(result), tx));
        });
    }

    /// The viewer state, when a log is being viewed.
    pub fn viewer(&self) -> Option<&viewer::ViewerState> {
        match &self.state {
            AppState::Viewing(vs) => Some(vs),
            _ => None,
        }
    }

    /// The viewer state, when a log is being viewed.
    pub fn viewer_mut(&mut self) -> Option<&mut viewer::ViewerState> {
        match &mut self.state {
            AppState::Viewing(vs) => Some(vs),
            _ => None,
        }
    }

    /// Show the open-file dialog; the answer arrives as `FileSelected`.
    fn open_file_dialog(&self, tx: &mut Tx) {
        let options = pick_file_options(self.config.last_directory.clone());
        tx.open_file(options, |s: &mut App, result, tx| match result {
            Ok(path) => s.update(Message::FileSelected(path), tx),
            Err(e) => s.state = AppState::Error(format!("Could not open file dialog: {e}")),
        });
    }

    /// Parse the selected session (or the first session if none selected)
    /// in the background; yields `Message::ViewerParsed`.
    fn parse_session(&self) {
        let lines = Arc::clone(&self.lines);
        let sessions = self.sessions.clone();
        let selected_name = self.selected_session.clone();

        self.spawn(
            move || {
                // Find the session matching the selected name.
                // Session names are display strings (Session::to_string()),
                // so match against all sessions regardless of filtering.
                let session_idx = selected_name
                    .and_then(|sel| sessions.iter().position(|s| s.to_string() == sel));
                let lines_to_extract = session_idx.map_or_else(
                    || lines.as_ref().clone(),
                    |idx| parser::extract_session_lines(&lines, &sessions[idx], &sessions),
                );
                // Format lines (You/Your replacement, pet attribution,
                // apostrophe normalization) before parsing
                let (formatted_lines, _player_names) = formatter::format_log(lines_to_extract);
                Box::new(log_parser::parse_log(&formatted_lines))
            },
            Message::ViewerParsed,
        );
    }
}

// ── Messages ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub enum Message {
    // File loading
    OpenFile,
    FileSelected(Option<PathBuf>),
    FileLoaded(Result<Arc<Vec<String>>, String>),
    SessionsDetected(Vec<parser::Session>),

    // Viewer parsed result
    ViewerParsed(Box<log_data::LogData>),

    // Export modal
    CloseExportModal,
    ToggleZip,
    ToggleZeroLog,
    ToggleRename,
    ToggleExportAll,
    Export,
    ExportComplete(Result<DoneInfo, String>),
    BatchExportComplete(Result<BatchExportResult, String>),
    DismissExportResult,

    // Update notification
    UpdateCheckResult(Option<update::NewRelease>),
    OpenReleasePage,
    DismissUpdate,
    DismissUpdateForever,

    // Viewer messages
    Viewer(viewer::ViewerMessage),
}

/// `on_press` handler that sends `msg` through `App::update`.
pub fn send(msg: Message) -> impl Fn(&mut App, &mut Tx) + 'static {
    move |s: &mut App, tx: &mut Tx| s.update(msg.clone(), tx)
}

// ── Update ──────────────────────────────────────────────────────────────────

impl App {
    #[allow(clippy::too_many_lines)] // message dispatch — one match arm per message
    pub fn update(&mut self, message: Message, tx: &mut Tx) {
        match message {
            Message::OpenFile => self.open_file_dialog(tx),

            Message::FileSelected(path) => {
                if let Some(p) = path {
                    self.config.set_last_directory_from_file(&p);
                    self.config.save();

                    self.file_name = p
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default();
                    self.file_path = Some(p.clone());
                    self.state = AppState::Loading;
                    self.loading_phase = "Reading file...";

                    self.spawn(move || load_file(&p), Message::FileLoaded);
                } // None: user cancelled
            }

            Message::FileLoaded(result) => match result {
                Ok(lines) => {
                    self.lines = Arc::clone(&lines);
                    self.state = AppState::Loading;
                    self.loading_phase = "Detecting sessions...";

                    self.spawn(
                        move || parser::detect_sessions(&lines),
                        Message::SessionsDetected,
                    );
                }
                Err(e) => self.state = AppState::Error(e),
            },

            Message::SessionsDetected(sessions) => {
                self.sessions = sessions;
                // Only show raid/instance sessions in the dropdown —
                // overworld sessions (Orgrimmar, Stranglethorn Vale, etc.)
                // are noise for a combat log viewer.
                self.session_names = self
                    .sessions
                    .iter()
                    .filter(|s| s.is_raid)
                    .map(std::string::ToString::to_string)
                    .collect();

                // Auto-select first raid session (or none: don't keep the previous file's)
                self.selected_session = self.session_names.first().cloned();

                self.state = AppState::Loading;
                self.loading_phase = "Formatting and parsing log...";

                if self.session_names.is_empty() {
                    // No sessions detected — parse entire log as one session
                    let lines = Arc::clone(&self.lines);
                    self.spawn(
                        move || {
                            let (formatted_lines, _player_names) =
                                formatter::format_log(lines.as_ref().clone());
                            Box::new(log_parser::parse_log(&formatted_lines))
                        },
                        Message::ViewerParsed,
                    );
                } else {
                    // Parse the first session automatically
                    self.parse_session();
                }
            }

            Message::ViewerParsed(log_data) => {
                let mut vs = viewer::ViewerState::new(*log_data, self.config.view.as_ref());
                // Provide session list to the viewer for the header dropdown
                vs.session_names.clone_from(&self.session_names);
                vs.selected_session_name.clone_from(&self.selected_session);
                // Restore tracked auras from config
                vs.tracked_auras.clone_from(&self.config.tracked_auras);
                self.state = AppState::Viewing(Box::new(vs));
            }

            // ── Export modal ────────────────────────────────────────────
            Message::CloseExportModal | Message::DismissExportResult => {
                self.show_export_modal = false;
                self.export_result = None;
                self.batch_export_result = None;
                self.export_all = false;
            }

            Message::ToggleZip => self.create_zip = !self.create_zip,
            Message::ToggleZeroLog => self.zero_log = !self.zero_log,
            Message::ToggleRename => self.rename_output = !self.rename_output,
            Message::ToggleExportAll => self.export_all = !self.export_all,

            Message::Export => self.start_export(),

            Message::ExportComplete(result) => {
                self.exporting = false;
                self.export_result = Some(result);
            }
            Message::BatchExportComplete(result) => {
                self.exporting = false;
                self.batch_export_result = Some(result);
            }

            // ── Update notification ──────────────────────────────────────
            Message::UpdateCheckResult(release) => {
                // Don't show if user dismissed this exact version
                let dismissed = release.as_ref().is_some_and(|info| {
                    self.config.dismissed_version.as_deref() == Some(&info.version)
                });
                if !dismissed {
                    self.update_available = release;
                }
            }

            Message::OpenReleasePage => update::open_release_page(),

            Message::DismissUpdate => self.update_available = None,

            Message::DismissUpdateForever => {
                if let Some(ref info) = self.update_available {
                    self.config.dismissed_version = Some(info.version.clone());
                    self.config.save();
                }
                self.update_available = None;
            }

            // ── Viewer messages ─────────────────────────────────────────
            Message::Viewer(viewer_msg) => self.update_viewer(viewer_msg, tx),
        }
    }

    /// Route a viewer message, intercepting the ones that need app-level handling.
    fn update_viewer(&mut self, viewer_msg: viewer::ViewerMessage, tx: &mut Tx) {
        use viewer::ViewerMessage as VM;
        match viewer_msg {
            VM::LoadFile => self.open_file_dialog(tx),
            VM::ShowExport => self.open_export(),
            VM::SwitchSession(name) => {
                self.selected_session = Some(name);
                self.state = AppState::Loading;
                self.loading_phase = "Switching session...";
                self.parse_session();
            }
            VM::SaveViewPrefs => {
                if let AppState::Viewing(ref mut viewer_state) = self.state {
                    // Snapshot current view prefs into config
                    self.config.view = Some(config::ViewPrefs {
                        damage_type: viewer_state.damage_type.to_config_key().to_string(),
                        healing_type: viewer_state.healing_type.to_config_key().to_string(),
                        damage_per_second: false,
                        healing_per_second: false,
                        default_tab: viewer_state.current_tab.to_config_key().to_string(),
                    });
                    self.config.save();
                    // Clear dirty flag in viewer
                    viewer_state.update(viewer_msg, tx);
                }
            }
            VM::Quit => tx.quit(),
            VM::ToggleAura(_) | VM::ApplyAuraPreset(_) | VM::ClearAuras => {
                if let AppState::Viewing(ref mut viewer_state) = self.state {
                    viewer_state.update(viewer_msg, tx);
                    // Persist tracked auras to config after change
                    self.config
                        .tracked_auras
                        .clone_from(&viewer_state.tracked_auras);
                    self.config.save();
                }
            }
            other => {
                if let AppState::Viewing(ref mut viewer_state) = self.state {
                    viewer_state.update(other, tx);
                }
            }
        }
    }

    /// Show the export window fresh: no stale result, no dropdown or tooltip left open above it.
    fn open_export(&mut self) {
        self.show_export_modal = true;
        self.export_result = None;
        self.batch_export_result = None;
        self.open_select = None;
        self.hover_tip = None;
    }

    fn start_export(&mut self) {
        // One export at a time: a second click would write the same files concurrently.
        if self.exporting {
            return;
        }
        let Some(file_path) = self.file_path.clone() else {
            self.export_result = Some(Err("No file selected".to_string()));
            return;
        };

        let lines = Arc::clone(&self.lines);
        let sessions = self.sessions.clone();

        // Batch export: all raid sessions as individual zips
        if self.export_all {
            let output_dir = file_path
                .parent()
                .map_or_else(|| PathBuf::from("."), Path::to_path_buf);
            let zero_log = self.zero_log;
            self.exporting = true;
            self.spawn(
                move || {
                    export::do_batch_export(
                        &lines,
                        &sessions,
                        &output_dir,
                        zero_log,
                        Some(&file_path),
                    )
                },
                Message::BatchExportComplete,
            );
            return;
        }

        // Single session export
        let selected = self.selected_session.clone();

        // Look up session metadata for descriptive filename.
        // Search unfiltered `sessions` directly (session_names is raid-filtered).
        let session_idx = self
            .selected_session
            .as_ref()
            .and_then(|sel| self.sessions.iter().position(|s| s.to_string() == *sel));
        let (players, zone, start_time, start_year) = session_idx.map_or_else(
            || (Vec::new(), String::new(), 0.0, None),
            |idx| {
                let s = &self.sessions[idx];
                (
                    s.you_players.clone(),
                    s.name.clone(),
                    s.start_time,
                    s.start_year,
                )
            },
        );

        let opts = ExportOptions {
            file_path,
            create_zip: self.create_zip,
            zero_log: self.zero_log,
            rename_output: self.rename_output,
            session_player_names: players,
            session_zone_name: zone,
            session_start_time: start_time,
            session_start_year: start_year,
        };

        self.exporting = true;
        self.spawn(
            move || export::do_export(&lines, &sessions, selected.as_deref(), &opts),
            Message::ExportComplete,
        );
    }

    // ── Keyboard ────────────────────────────────────────────────────────────

    /// Window-wide shortcuts: Escape, arrows, Ctrl/Cmd+O/E/Q, number keys for tabs.
    fn on_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        use viewer::ViewerMessage as VM;
        let viewing_detail = matches!(&self.state, AppState::Viewing(vs) if vs.detail.is_some());
        // Shortcuts below act on the main window, not behind the export window.
        let modal = self.show_export_modal;
        match &ev.key {
            // Escape: close topmost overlay
            Key::Escape => {
                if modal {
                    self.update(Message::CloseExportModal, tx);
                } else if viewing_detail && let Some(vs) = self.viewer_mut() {
                    vs.detail = None;
                } else {
                    return false;
                }
            }
            // Up/Down arrows: cycle players in detail view
            Key::Up if viewing_detail => self.update(Message::Viewer(VM::DetailPrev), tx),
            Key::Down if viewing_detail => self.update(Message::Viewer(VM::DetailNext), tx),
            // Ctrl/Cmd+O: open file (the Load button is disabled while loading, too)
            _ if ev.is_command('o') && !modal && !matches!(self.state, AppState::Loading) => {
                self.open_file_dialog(tx);
            }
            // Ctrl/Cmd+E: export (when viewing)
            _ if ev.is_command('e') && !modal && matches!(self.state, AppState::Viewing(_)) => {
                self.open_export();
            }
            // Ctrl/Cmd+Q: quit
            _ if ev.is_command('q') => tx.quit(),
            // Number keys 1-7: switch tabs (not while typing or in the detail overlay)
            Key::Text(c)
                if !(ev.mods.cmd || ev.mods.ctrl || ev.mods.alt)
                    && !modal
                    && !tx.text_focused()
                    && !viewing_detail =>
            {
                let tab = match c.as_str() {
                    "1" => viewer::ViewerTab::Meters,
                    "2" => viewer::ViewerTab::Utility,
                    "3" => viewer::ViewerTab::DeathLog,
                    "4" => viewer::ViewerTab::Timeline,
                    "5" => viewer::ViewerTab::Loot,
                    "6" => viewer::ViewerTab::Consumes,
                    "7" => viewer::ViewerTab::Events,
                    _ => return false,
                };
                if !matches!(self.state, AppState::Viewing(_)) {
                    return false;
                }
                self.update(Message::Viewer(VM::SwitchTab(tab)), tx);
            }
            _ => return false,
        }
        true
    }

    // ── View ────────────────────────────────────────────────────────────────

    fn view(&self, _cx: &mut Cx<App>) -> El {
        ui::begin(self);
        let content = match &self.state {
            AppState::Empty => self.view_empty(),
            AppState::Loading => self.view_loading(),
            AppState::Viewing(viewer_state) => viewer_state.view(),
            AppState::Error(err) => Self::view_error(err),
        };

        let mut body = col().w_full().h_full().fill(ui::BG);
        // Prepend update banner if a new version is available
        if let Some(ref release) = self.update_available {
            body = body.child(Self::view_update_banner(release));
        }
        body = body.child(content.grow(1.0).min_h(0.0));

        // Export modal overlays everything
        if self.show_export_modal {
            body = body.child(self.view_export_modal());
        }
        ui::root(body)
    }

    /// Top bar shared by the welcome, loading and error screens.
    fn simple_header(enabled: bool) -> El {
        let load = if enabled {
            ui::header_button("Load File").on_press(send(Message::OpenFile))
        } else {
            ui::header_button("Load File").opacity(0.5)
        };
        let mut header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(load)
            .child(ui::fill());
        if enabled {
            header = header.child(quit_button());
        }
        header
    }

    /// Full-window screen: header plus centered `content`.
    fn screen(enabled: bool, content: El) -> El {
        col()
            .w_full()
            .h_full()
            .padding(20.0)
            .gap(10.0)
            .child(Self::simple_header(enabled))
            .child(col().w_full().grow(1.0).center().child(content))
    }

    // ── Empty State (Welcome Screen) ────────────────────────────────────

    #[allow(clippy::unused_self)] // view method for consistency
    fn view_empty(&self) -> El {
        let welcome = col()
            .gap(8.0)
            .items_center()
            .child(txt("CombatScribe", 32.0, Color::WHITE))
            .child(txt(
                "WoW Vanilla Combat Log Viewer",
                14.0,
                theme::TEXT_SECONDARY,
            ))
            .child(
                el().py(20.0).child(
                    ui::primary_button("Load Combat Log", 16.0)
                        .key("welcome-load")
                        .px(40.0)
                        .py(14.0)
                        .on_press(send(Message::OpenFile)),
                ),
            )
            .child(txt(
                "Supports WoWCombatLog.txt and .zip files",
                12.0,
                theme::TEXT_MUTED,
            ));
        Self::screen(true, welcome)
    }

    // ── Loading State ───────────────────────────────────────────────────

    fn view_loading(&self) -> El {
        let loading = col()
            .gap(8.0)
            .items_center()
            .child(
                row()
                    .gap(10.0)
                    .center_y()
                    .child(ui::spinner(18.0))
                    .child(txt("Loading", 20.0, Color::WHITE)),
            )
            .child(txt(self.loading_phase, 13.0, theme::TEXT_SECONDARY))
            .child(txt(self.file_name.clone(), 11.0, theme::TEXT_MUTED));
        Self::screen(false, loading)
    }

    // ── Error State ─────────────────────────────────────────────────────

    fn view_error(err: &str) -> El {
        let error_content = col()
            .gap(12.0)
            .items_center()
            .child(txt("Error", 24.0, srgb(1.0, 0.3, 0.3)))
            .child(txt(err, 14.0, srgb(1.0, 0.5, 0.5)))
            .child(
                ui::primary_button("Load Another File", 14.0)
                    .px(28.0)
                    .py(10.0)
                    .on_press(send(Message::OpenFile)),
            );
        Self::screen(true, error_content)
    }

    // ── Update Banner ────────────────────────────────────────────────────

    fn view_update_banner(release: &update::NewRelease) -> El {
        let label = txt(
            format!(
                "CombatScribe v{} is available  (you have v{})",
                release.version,
                update::CURRENT_VERSION,
            ),
            13.0,
            Color::WHITE,
        );

        let download_btn = row()
            .px(14.0)
            .py(4.0)
            .radius(4.0)
            .fill(srgb(0.15, 0.55, 0.35))
            .hover_fill(srgb(0.20, 0.65, 0.40))
            .border(1.0, theme::srgba(0.20, 0.70, 0.45, 0.4))
            .cursor(rune::Cursor::Pointer)
            .child(txt("Download", 12.0, Color::WHITE))
            .on_press(send(Message::OpenReleasePage));

        let dismiss_btn = ui::ghost(txt("Dismiss", 11.0, theme::TEXT_SECONDARY).px(10.0).py(4.0))
            .on_press(send(Message::DismissUpdate));

        let skip_btn = ui::ghost(
            txt("Skip this version", 11.0, theme::TEXT_MUTED)
                .px(10.0)
                .py(4.0),
        )
        .on_press(send(Message::DismissUpdateForever));

        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .px(16.0)
            .py(8.0)
            .radius(4.0)
            .fill(srgb(0.15, 0.25, 0.45))
            .border(1.0, srgb(0.25, 0.40, 0.85))
            .child(label)
            .child(ui::fill())
            .child(download_btn)
            .child(dismiss_btn)
            .child(skip_btn)
    }

    /// Build a preview string for the rename checkbox label.
    fn export_filename_preview(&self) -> String {
        // Search unfiltered `sessions` directly (session_names is raid-filtered).
        let session_idx = self
            .selected_session
            .as_ref()
            .and_then(|sel| self.sessions.iter().position(|s| s.to_string() == *sel));

        if let Some(idx) = session_idx {
            let s = &self.sessions[idx];
            let player_part = if s.you_players.is_empty() {
                "Unknown".to_string()
            } else {
                s.you_players.join("-")
            };
            let raid_part = export::sanitize_zone_for_filename(&s.name);
            let raid_part = if raid_part.is_empty() {
                "Export".to_string()
            } else {
                raid_part
            };
            let date_part = parser::date_from_session_timestamp(s.start_time, s.start_year);
            format!("Rename to {player_part}-{raid_part}-{date_part}-export.txt")
        } else {
            "Rename output to Player-Raid-Date-export.txt".to_string()
        }
    }

    // ── Export Modal Overlay ─────────────────────────────────────────────

    fn view_export_modal(&self) -> El {
        let raid_count = self.sessions.iter().filter(|s| s.is_raid).count();
        let title = if self.export_all {
            "Export All Sessions"
        } else {
            "Export Session"
        };

        let session_label = if self.export_all {
            format!("{raid_count} raid sessions will be exported as individual zip files")
        } else if let Some(ref sel) = self.selected_session {
            sel.clone()
        } else {
            "No session selected".to_string()
        };

        let mut options = col().gap(10.0);

        // "Export all" checkbox (only shown when multiple raid sessions exist)
        if raid_count > 1 {
            options = options.child(ui::checkbox(
                &format!("Export all raid sessions ({raid_count} sessions)"),
                self.export_all,
                send(Message::ToggleExportAll),
            ));
        }

        // Single-session options (hidden when export_all is active)
        if !self.export_all {
            options = options
                .child(ui::checkbox(
                    "Create ZIP archive",
                    self.create_zip,
                    send(Message::ToggleZip),
                ))
                .child(ui::checkbox(
                    &self.export_filename_preview(),
                    self.rename_output,
                    send(Message::ToggleRename),
                ));
        }

        options = options.child(ui::checkbox(
            "Zero (clear) original log file after export",
            self.zero_log,
            send(Message::ToggleZeroLog),
        ));

        let mut modal_content = col()
            .gap(12.0)
            .padding(24.0)
            .w(420.0)
            .radius(8.0)
            .fill(srgb(0.12, 0.13, 0.15))
            .border(1.0, theme::SURFACE_BORDER)
            .role("dialog")
            .label(title)
            // Traps focus; a press outside or Escape closes it.
            .modal(true, |s: &mut App| {
                s.show_export_modal = false;
                s.export_result = None;
                s.batch_export_result = None;
                s.export_all = false;
            })
            .child(bold(title, 18.0, Color::WHITE))
            .child(txt(session_label, 12.0, theme::TEXT_SECONDARY))
            .child(ui::divider())
            .child(options);

        if self.zero_log {
            modal_content = modal_content.child(
                col()
                    .gap(2.0)
                    .child(txt(
                        "The original log file will be emptied after export.",
                        12.0,
                        srgb(1.0, 0.6, 0.2),
                    ))
                    .child(txt(
                        "Only use this for the live WoWCombatLog.txt so WoW starts a fresh log.",
                        11.0,
                        theme::TEXT_MUTED,
                    )),
            );
        }

        // Show batch result, single result, or action buttons
        let bottom_section = if let Some(ref result) = self.batch_export_result {
            Self::view_batch_result(result)
        } else if let Some(ref result) = self.export_result {
            Self::view_single_result(result)
        } else {
            action_row("Export", self.exporting)
        };

        modal_content = modal_content.child(ui::divider()).child(bottom_section);

        // Semi-transparent backdrop behind the centered card.
        col()
            .key("export-modal")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .center()
            .fill(Color::BLACK.alpha(0.6))
            .child(modal_content)
    }

    /// Render the result section for a single-session export.
    fn view_single_result(result: &Result<DoneInfo, String>) -> El {
        match result {
            Ok(info) => {
                let mut details = col().gap(4.0).child(txt(
                    format!("Exported {} lines", info.line_count),
                    13.0,
                    srgb(0.3, 0.8, 0.5),
                ));
                details = details.child(txt(info.output_path.clone(), 11.0, theme::TEXT_SECONDARY));
                if !info.player_names.is_empty() {
                    details = details.child(txt(
                        format!("Players: {}", info.player_names.join(", ")),
                        11.0,
                        theme::TEXT_SECONDARY,
                    ));
                }
                if info.zipped {
                    details =
                        details.child(txt("ZIP archive created", 11.0, theme::TEXT_SECONDARY));
                }
                if info.zeroed {
                    details =
                        details.child(txt("Original log file cleared", 11.0, srgb(1.0, 0.6, 0.2)));
                }
                col().gap(12.0).child(details).child(done_button())
            }
            Err(e) => export_failed(e),
        }
    }

    /// Render the result section for a batch export.
    fn view_batch_result(result: &Result<BatchExportResult, String>) -> El {
        match result {
            Ok(info) => {
                let mut details = col().gap(4.0).child(txt(
                    format!(
                        "Exported {} sessions ({} total lines)",
                        info.sessions_exported, info.total_lines
                    ),
                    13.0,
                    srgb(0.3, 0.8, 0.5),
                ));
                for f in &info.files {
                    details = details.child(txt(f.clone(), 11.0, theme::TEXT_SECONDARY));
                }
                if info.zeroed {
                    details =
                        details.child(txt("Original log file cleared", 11.0, srgb(1.0, 0.6, 0.2)));
                }
                col().gap(12.0).child(details).child(done_button())
            }
            Err(e) => export_failed(e),
        }
    }
}

// ── Shared buttons ──────────────────────────────────────────────────────────

/// Small muted "Quit" button in the header.
pub fn quit_button() -> El {
    ui::ghost(txt("Quit", 11.0, theme::TEXT_SECONDARY).px(14.0).py(5.0))
        .on_press(send(Message::Viewer(viewer::ViewerMessage::Quit)))
}

/// Cancel + primary action, side by side.
fn action_row(primary: &str, busy: bool) -> El {
    let action = if busy {
        ui::primary_button("Exporting\u{2026}", 14.0).opacity(0.6)
    } else {
        ui::primary_button(primary, 14.0).on_press(send(Message::Export))
    };
    row()
        .w_full()
        .gap(8.0)
        .child(
            ui::secondary_button("Cancel", 14.0)
                .grow(1.0)
                .on_press(send(Message::CloseExportModal)),
        )
        .child(action.grow(1.0))
}

fn done_button() -> El {
    ui::primary_button("Done", 14.0)
        .w_full()
        .on_press(send(Message::DismissExportResult))
}

fn export_failed(e: &str) -> El {
    col()
        .gap(12.0)
        .child(txt(
            format!("Export failed: {e}"),
            13.0,
            srgb(1.0, 0.3, 0.3),
        ))
        .child(action_row("Retry", false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Mods, Runtime};

    fn runtime() -> Runtime<App> {
        let env = Env {
            system_dark: true,
            scale: 1.0,
        };
        Runtime::new(App::new_unbound(), App::view, (1200.0, 800.0), env)
    }

    fn key(rt: &mut Runtime<App>, key: Key) -> bool {
        let mut handled = false;
        let ev = KeyEvent {
            key,
            mods: Mods::NONE,
        };
        rt.update(|s, tx| handled = s.on_key(&ev, tx));
        handled
    }

    #[test]
    fn escape_closes_export_window_and_is_unhandled_when_nothing_is_open() {
        let mut rt = runtime();
        rt.update(|s, _| s.open_export());
        assert!(key(&mut rt, Key::Escape));
        assert!(!rt.state.show_export_modal);
        assert!(!key(&mut rt, Key::Escape), "nothing left to dismiss");
    }

    #[test]
    fn opening_export_clears_stale_results_and_overlays() {
        let mut rt = runtime();
        rt.update(|s, _| {
            s.batch_export_result = Some(Err("old".into()));
            s.export_result = Some(Err("old".into()));
            s.open_select = Some("encounter".into());
            s.hover_tip = Some("save-view".into());
            s.open_export();
        });
        let s = &rt.state;
        assert!(s.batch_export_result.is_none() && s.export_result.is_none());
        assert!(s.open_select.is_none() && s.hover_tip.is_none());
    }

    #[test]
    fn export_is_ignored_while_one_is_running() {
        let mut rt = runtime();
        // With no file, Export reports an error at once, unless an export is already running.
        rt.update(|s, tx| {
            s.exporting = true;
            s.update(Message::Export, tx);
        });
        assert!(rt.state.export_result.is_none());
        rt.update(|s, tx| {
            s.exporting = false;
            s.update(Message::Export, tx);
        });
        assert!(rt.state.export_result.is_some());
    }

    #[test]
    fn a_file_without_raid_sessions_clears_the_previous_selection() {
        let mut rt = runtime();
        rt.update(|s, tx| {
            s.selected_session = Some("Molten Core".into());
            s.update(Message::SessionsDetected(Vec::new()), tx);
        });
        assert!(rt.state.selected_session.is_none());
    }
}
