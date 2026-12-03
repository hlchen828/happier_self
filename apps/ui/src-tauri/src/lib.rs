#[cfg(desktop)]
mod autostart;

#[cfg(desktop)]
mod background_command;

#[cfg(desktop)]
mod app_icon;

#[cfg(desktop)]
mod menu;

#[cfg(desktop)]
mod menu_bar;

#[cfg(desktop)]
mod tray;

#[cfg(desktop)]
mod pet_overlay;

#[cfg(desktop)]
mod system_tasks;

#[cfg(desktop)]
mod desktop_notification;

#[cfg(desktop)]
mod window_chrome;

#[cfg(desktop)]
mod startup;

#[cfg(desktop)]
mod shutdown;

#[cfg(any(target_os = "windows", test))]
mod single_instance;

#[cfg(target_os = "linux")]
mod linux_webkit_env;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// The main-thread native test harness reuses these modules with its own isolated setup.
// Embed the product Info.plist only in the product entrypoint, not in that test executable.
#[cfg(not(test))]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(target_os = "linux")]
    linux_webkit_env::apply_before_gtk_init();

    #[cfg(desktop)]
    if std::env::args_os().skip(1).any(|arg| arg == "--uninstall-desktop-components") {
        #[cfg(target_os = "windows")]
        if let Err(error) = single_instance::ensure_no_running_desktop(&context.config().identifier) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        // No single-instance forwarding, webviews, tray, or setup acquisition.
        // Windows installers wait for this process before removing its bundled helper.
        let result = tauri::Builder::default()
            // Register the existing login-item adapter so cleanup can remove this app's
            // registration. Registering the adapter never enables a login item.
            .setup(|app| {
                autostart::register(app)?;
                Ok(())
            })
            .build(context)
            .map_err(|error| format!("Unable to initialize desktop cleanup: {error}"))
            .and_then(|app| system_tasks::uninstall_desktop_components(app.handle()));
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        std::process::exit(0);
    }

    let mut builder = tauri::Builder::default();

    // First, as the plugin requires: a second launch hands its arguments to this process and exits
    // before it creates anything (R16 — one app and one tray per channel).
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            #[cfg(target_os = "windows")]
            for argument in &args {
                desktop_notification::handle_activation(app, argument);
            }
            menu_bar::on_second_launch(app, args);
        }));
        builder = builder.plugin(tauri_plugin_deep_link::init());
    }

    builder = builder
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(debug_assertions)]
    {
        builder = builder.plugin(tauri_plugin_mcp_bridge::init_with_config(
            tauri_plugin_mcp_bridge::Config::localhost_only(),
        ));
    }

    #[cfg(desktop)]
    {
        // One global router for every menu command; muda delivers the tray menu and the macOS app
        // menu through the same channel, and registering it twice would double every Quit.
        builder = builder.on_menu_event(menu::handle_menu_event);

        // tauri's default macOS menu quits through the predefined item's native `terminate:`, which
        // never reaches `RunEvent::ExitRequested` and so would skip the shutdown handoff entirely.
        #[cfg(target_os = "macos")]
        {
            builder = builder.menu(menu::build_app_menu);
        }

        builder = builder
            .manage(pet_overlay::DesktopPetOverlayState::default())
            .manage(system_tasks::SystemTasksState::default())
            .manage(shutdown::DesktopShutdownState::default())
            .manage(desktop_notification::PendingNotificationData::default())
            .manage(menu_bar::MenuBarState::default())
            .invoke_handler(tauri::generate_handler![
                desktop_dialog::desktop_pick_ssh_identity_file,
                tray::desktop_set_tray_state,
                pet_overlay::sync_desktop_pet_overlay_state,
                pet_overlay::desktop_pet_overlay_read_window_state,
                pet_overlay::desktop_pet_overlay_set_input_locked,
                pet_overlay::desktop_pet_overlay_sync_element_metrics,
                pet_overlay::desktop_pet_overlay_start_drag_session,
                pet_overlay::desktop_pet_overlay_apply_drag_delta,
                pet_overlay::desktop_pet_overlay_release_drag_velocity,
                pet_overlay::desktop_pet_overlay_apply_momentum_delta,
                pet_overlay::desktop_pet_overlay_end_drag_session,
                pet_overlay::desktop_pet_overlay_reset_position,
                pet_overlay::emit_desktop_pet_overlay_interaction_result,
                pet_overlay::desktop_pet_overlay_show_main_window,
                system_tasks::start_system_task,
                system_tasks::cancel_system_task,
                system_tasks::get_system_task_snapshot,
                system_tasks::system_tasks_open_log_path,
                system_tasks::respond_system_task_prompt,
                system_tasks::desktop_uninstall_components,
                window_chrome::desktop_get_window_chrome_policy,
                window_chrome::desktop_set_native_title_bar,
                window_chrome::desktop_get_window_state,
                window_chrome::desktop_minimize_window,
                window_chrome::desktop_toggle_window_maximize,
                window_chrome::desktop_close_window,
                desktop_notification::desktop_show_clickable_notification,
                desktop_notification::desktop_take_pending_notification_data,
                window_chrome::desktop_show_main_window,
                window_chrome::desktop_start_window_dragging,
                shutdown::desktop_finish_shutdown,
                app_icon::desktop_get_app_icon,
                app_icon::desktop_set_app_icon
            ]);
    }

    builder
        .setup(|app| {
            #[cfg(desktop)]
            {
                // Windows/Linux already present the window through the single-instance callback.
                #[cfg(target_os = "macos")]
                {
                    use tauri_plugin_deep_link::DeepLinkExt;
                    let handle = app.handle().clone();
                    app.deep_link().on_open_url(move |_event| {
                        window_chrome::request_show_main_window(&handle);
                    });
                }
                system_tasks::set_desktop_context(app.handle())?;
                autostart::register(app)?;
                // Preserve a retained toast's data before the cold-launch renderer subscribes.
                #[cfg(target_os = "windows")]
                for argument in std::env::args().skip(1) {
                    desktop_notification::handle_activation(app.handle(), &argument);
                }
                // The main window first (unless this is a login start in menu-bar mode), so the
                // tray can follow its theme events on Windows.
                // The saved icon first: the main window takes it as it is built.
                app_icon::register(app);
                window_chrome::register(app)?;
                tray::register(app)?;
                pet_overlay::register(app)?;
                menu_bar::register(app.handle());
            }

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            #[cfg(desktop)]
            match event {
                tauri::RunEvent::ExitRequested { code, ref api, .. } => {
                    if shutdown::handle_exit_requested(app_handle, code) {
                        api.prevent_exit();
                    }
                }
                #[cfg(not(target_os = "macos"))]
                tauri::RunEvent::Exit => window_chrome::flush_main_window_frame(app_handle),
                tauri::RunEvent::Ready => {
                    startup::emit_ready(app_handle);
                    window_chrome::present_main_window_for_lifecycle_event(
                        app_handle,
                        window_chrome::DesktopMainWindowLifecycleEvent::AppReady,
                    );
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen {
                    has_visible_windows,
                    ..
                } => {
                    window_chrome::present_main_window_for_lifecycle_event(
                        app_handle,
                        window_chrome::DesktopMainWindowLifecycleEvent::MacOsReopen {
                            has_visible_windows,
                        },
                    );
                }
                _ => {}
            }
        });
}

#[cfg(desktop)]
mod desktop_dialog {
    use tauri::AppHandle;
    use tauri_plugin_dialog::DialogExt;
    use tokio::sync::oneshot;

    #[tauri::command]
    pub async fn desktop_pick_ssh_identity_file(app: AppHandle) -> Result<Option<String>, String> {
        let (tx, rx) = oneshot::channel::<Option<String>>();

        app.dialog().file().pick_file(move |path| {
            let _ = tx.send(path.map(|p| p.to_string()));
        });

        rx.await
            .map_err(|_| "Failed to receive dialog selection".to_string())
    }
}
