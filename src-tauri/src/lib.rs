mod audio_capture;
mod process;

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub struct PendingUpdate {
    pub update: Update,
    pub bytes: Vec<u8>,
}

pub struct AppState {
    pub audio_engine: Mutex<audio_capture::AudioCaptureEngine>,
    pub pending_update: Mutex<Option<PendingUpdate>>,
    pub update_check_started: AtomicBool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CaptureStartResult {
    pub sample_rate: u32,
    pub channels: u32,
    pub target_exe: Option<String>,
    pub target_pid: u32,
    pub is_excluded: bool,
}

#[tauri::command]
fn get_audio_apps() -> Vec<process::AudioAppInfo> {
    process::list_active_applications()
}

#[tauri::command]
fn get_pid_from_window(label: String) -> Option<u32> {
    process::get_pid_from_window_label(&label)
}

#[tauri::command]
fn detect_window_app(label: String) -> Option<process::WindowDetectResult> {
    process::find_pid_and_exe_by_title_or_hwnd(&label).map(|(pid, exe_name)| {
        let display_name = exe_name
            .strip_suffix(".exe")
            .or_else(|| exe_name.strip_suffix(".EXE"))
            .unwrap_or(&exe_name)
            .to_string();
        process::WindowDetectResult {
            pid,
            exe_name,
            display_name,
        }
    })
}

#[tauri::command]
fn start_audio_capture(
    state: State<'_, AppState>,
    on_audio_chunk: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    target_exes: Option<Vec<String>>,
    target_pid: Option<u32>,
    exclude: Option<bool>,
) -> Result<CaptureStartResult, String> {
    let exclude = exclude.unwrap_or(true);
    let mut resolved_pid = target_pid.unwrap_or(0);
    let mut chosen_exe: Option<String> = None;

    if resolved_pid == 0 {
        if let Some(ref exes) = target_exes {
            if let Some((exe, pid)) = process::find_first_active_target(exes) {
                resolved_pid = pid;
                chosen_exe = Some(exe);
            }
        }
    }

    // Se estiver em modo de exclusão e nenhum PID for identificado, aciona o alvo inteligente
    // (priorizando o silenciamento do Discord para conversas por voz sem eco).
    if resolved_pid == 0 && exclude {
        let (def_exe, def_pid) = process::find_default_exclusion_target();
        resolved_pid = def_pid;
        chosen_exe = Some(def_exe);
    }

    let engine = state.audio_engine.lock().map_err(|e| e.to_string())?;
    let sample_rate = engine
        .start_capture(resolved_pid, exclude, on_audio_chunk)
        .map_err(|e| format!("{:?}", e))?;

    Ok(CaptureStartResult {
        sample_rate,
        channels: 2,
        target_exe: chosen_exe,
        target_pid: resolved_pid,
        is_excluded: exclude,
    })
}

#[tauri::command]
fn stop_audio_capture(state: State<'_, AppState>) -> Result<(), String> {
    let engine = state.audio_engine.lock().map_err(|e| e.to_string())?;
    engine.stop();
    Ok(())
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn restart_app(handle: tauri::AppHandle) {
    handle.restart();
}

#[tauri::command]
fn hide_screen_share_bar() -> u32 {
    process::hide_chromium_share_indicator()
}

fn install_pending_update(handle: &tauri::AppHandle) -> Result<bool, String> {
    let state = handle.state::<AppState>();
    let pending = {
        let mut guard = state.pending_update.lock().map_err(|e| e.to_string())?;
        guard.take()
    };

    if let Some(pending) = pending {
        let version = pending.update.version.clone();
        log::info!("🔧 Aplicando atualização v{}...", version);
        let _ = handle.emit(
            "updater:status",
            serde_json::json!({
                "stage": "installing",
                "version": version
            }),
        );
        pending
            .update
            .install(pending.bytes)
            .map_err(|e| e.to_string())?;
        handle.restart();
    }

    Ok(false)
}

#[tauri::command]
fn apply_pending_update(handle: tauri::AppHandle) -> Result<(), String> {
    install_pending_update(&handle).map(|_| ())
}

fn run_update_check(handle: tauri::AppHandle) {
    let state = handle.state::<AppState>();
    if state.update_check_started.swap(true, Ordering::SeqCst) {
        return;
    }

    let current_ver = env!("CARGO_PKG_VERSION").to_string();
    let _ = handle.emit(
        "updater:status",
        serde_json::json!({
            "stage": "checking",
            "currentVersion": current_ver
        }),
    );

    tauri::async_runtime::spawn(async move {
        // Breve respiro de 450ms para a animação de "checando atualizações" aparecer suavemente
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;

        let updater = match handle.updater() {
            Ok(u) => u,
            Err(e) => {
                log::warn!("Updater indisponível: {}", e);
                let _ = handle.emit(
                    "updater:status",
                    serde_json::json!({
                        "stage": "error",
                        "error": e.to_string()
                    }),
                );
                return;
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                let new_ver = update.version.clone();
                log::info!("🚀 Nova versão encontrada: {}", new_ver);
                let _ = handle.emit(
                    "updater:status",
                    serde_json::json!({
                        "stage": "downloading",
                        "version": new_ver,
                        "progress": 0
                    }),
                );

                let downloaded = AtomicU64::new(0);
                let last_pct = AtomicU64::new(0);
                let emit_handle = handle.clone();
                let ver_for_progress = new_ver.clone();

                // Separa download() de install() para que o NSIS no Windows NÃO feche o app
                // abruptamente antes de exibir o aviso e a contagem regressiva ao usuário.
                match update
                    .download(
                        move |chunk_len, content_len| {
                            let total_read =
                                downloaded.fetch_add(chunk_len as u64, Ordering::Relaxed)
                                    + chunk_len as u64;
                            if let Some(total) = content_len {
                                if total > 0 {
                                    let pct = ((total_read * 100) / total).min(100);
                                    let prev = last_pct.load(Ordering::Relaxed);
                                    if pct >= prev + 4 || pct == 100 {
                                        last_pct.store(pct, Ordering::Relaxed);
                                        let _ = emit_handle.emit(
                                            "updater:status",
                                            serde_json::json!({
                                                "stage": "downloading",
                                                "version": ver_for_progress,
                                                "progress": pct
                                            }),
                                        );
                                    }
                                }
                            }
                        },
                        || {},
                    )
                    .await
                {
                    Ok(bytes) => {
                        log::info!(
                            "✅ Download da v{} concluído ({} bytes)! Exibindo aviso por 6s antes de instalar...",
                            new_ver,
                            bytes.len()
                        );
                        {
                            let app_state = handle.state::<AppState>();
                            if let Ok(mut guard) = app_state.pending_update.lock() {
                                *guard = Some(PendingUpdate { update, bytes });
                            };
                        }

                        let _ = handle.emit(
                            "updater:status",
                            serde_json::json!({
                                "stage": "ready",
                                "version": new_ver,
                                "countdownSeconds": 6
                            }),
                        );

                        tokio::time::sleep(std::time::Duration::from_secs(6)).await;

                        if let Err(e) = install_pending_update(&handle) {
                            log::error!("Erro ao instalar atualização v{}: {}", new_ver, e);
                            let _ = handle.emit(
                                "updater:status",
                                serde_json::json!({
                                    "stage": "error",
                                    "error": e
                                }),
                            );
                        }
                    }
                    Err(e) => {
                        log::error!("Erro ao baixar atualização v{}: {}", new_ver, e);
                        let _ = handle.emit(
                            "updater:status",
                            serde_json::json!({
                                "stage": "error",
                                "error": e.to_string()
                            }),
                        );
                    }
                }
            }
            Ok(None) => {
                log::info!("Stream Literal está na versão mais recente (v{}).", current_ver);
                let _ = handle.emit(
                    "updater:status",
                    serde_json::json!({
                        "stage": "up_to_date",
                        "version": current_ver
                    }),
                );
            }
            Err(e) => {
                log::warn!("Verificação de atualização remota falhou: {}", e);
                let _ = handle.emit(
                    "updater:status",
                    serde_json::json!({
                        "stage": "error",
                        "error": e.to_string()
                    }),
                );
            }
        }
    });
}

#[tauri::command]
fn check_for_updates(handle: tauri::AppHandle) {
    run_update_check(handle);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app_state = AppState {
        audio_engine: Mutex::new(audio_capture::AudioCaptureEngine::new()),
        pending_update: Mutex::new(None),
        update_check_started: AtomicBool::new(false),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .manage(app_state)
        .plugin(tauri_plugin_log::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // Rede de segurança: se por qualquer motivo o frontend não chamar check_for_updates
            // em até 8 segundos, o próprio backend dispara a verificação para garantir auto-recuperação.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                let already_started = {
                    let st = handle.state::<AppState>();
                    st.update_check_started.load(Ordering::SeqCst)
                };
                if !already_started {
                    log::warn!("Frontend não iniciou check_for_updates em 8s; acionando fallback automático.");
                    run_update_check(handle);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_audio_apps,
            get_pid_from_window,
            detect_window_app,
            start_audio_capture,
            stop_audio_capture,
            get_app_version,
            restart_app,
            hide_screen_share_bar,
            check_for_updates,
            apply_pending_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
