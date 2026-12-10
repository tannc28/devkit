mod db;
#[cfg(feature = "e2e")]
mod e2e;
mod error;
mod files;
mod hashing;
mod kafka;
mod mqtt;
mod net;
mod redis_mod;
mod secrets;
mod ssh;

use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: &'static str,
    os: &'static str,
    arch: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo { version: env!("CARGO_PKG_VERSION"), os: std::env::consts::OS, arch: std::env::consts::ARCH }
}

/// The UI calls this after its first paint. With DEVKIT_PAINT_LOG=1 the app prints one line, which the
/// startup benchmark reads to measure spawn → first paint from outside the process.
#[tauri::command]
fn report_first_paint(ms_since_navigation: f64) {
    if std::env::var_os("DEVKIT_PAINT_LOG").is_some() {
        println!("devkit:first-paint nav_ms={ms_since_navigation:.1}");
    }
}

/// CLI entry for `devkit secret ...`; returns the process exit code.
pub fn secret_cli(args: &[String]) -> i32 {
    use std::io::Read;
    match (args.first().map(String::as_str), args.get(1)) {
        (Some("set"), Some(name)) => {
            let mut value = String::new();
            if std::io::stdin().read_to_string(&mut value).is_err() {
                eprintln!("cannot read the value from stdin");
                return 2;
            }
            let value = value.trim_end_matches(['\r', '\n']);
            if value.is_empty() {
                eprintln!("empty value: nothing stored");
                return 2;
            }
            match secrets::validate_name(name).and_then(|_| Ok(keyring::Entry::new(secrets::SERVICE, name)?.set_password(value)?)) {
                Ok(()) => {
                    println!("stored {name} ({} chars)", value.chars().count());
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        (Some("delete"), Some(name)) => match keyring::Entry::new(secrets::SERVICE, name).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => 0,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },
        _ => {
            eprintln!("usage: devkit secret set <name>   (value on stdin)\n       devkit secret delete <name>");
            2
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // One TLS crypto provider for every crate that uses rustls. ring keeps the build free of the
    // aws-lc C toolchain; its only gap is post-quantum key exchange.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(net::http::HttpState::default())
        .manage(net::realtime::RealtimeState::default())
        .manage(db::DbState::default())
        .manage(db::mongo::MongoState::default())
        .manage(redis_mod::RedisState::default())
        .manage(kafka::KafkaState::default())
        .manage(mqtt::MqttState::default());

    macro_rules! handlers {
        ($($extra:path),*) => {
            tauri::generate_handler![
                app_info,
                report_first_paint,
                secrets::secret_set,
                secrets::secret_get,
                secrets::secret_exists,
                secrets::secret_delete,
                files::ws_default_root,
                files::ws_list,
                files::ws_read,
                files::ws_write,
                files::ws_delete,
                files::ws_rename,
                files::read_text_file,
                files::write_text_file,
                hashing::hash_text,
                net::http::http_send,
                net::http::http_cancel,
                net::body::file_meta,
                net::body::save_body,
                net::realtime::sse_connect,
                net::realtime::ws_connect,
                net::realtime::ws_send,
                net::realtime::rt_close,
                db::db_connect,
                db::db_disconnect,
                db::db_schema,
                db::db_query,
                db::db_cancel,
                db::db_apply_edits,
                db::db_set_tx_mode,
                db::db_end_tx,
                db::explorer::db_databases,
                db::explorer::db_objects,
                db::explorer::db_table_details,
                db::explorer::db_foreign_keys,
                db::explorer::db_ddl,
                db::explorer::db_explain,
                db::explorer::db_table_page,
                db::mongo::mongo_connect,
                db::mongo::mongo_disconnect,
                db::mongo::mongo_databases,
                db::mongo::mongo_collections,
                db::mongo::mongo_indexes,
                db::mongo::mongo_find,
                db::mongo::mongo_aggregate,
                db::mongo::mongo_count,
                db::mongo::mongo_distinct,
                db::mongo::mongo_run_command,
                db::mongo::mongo_explain,
                db::mongo::mongo_write,
                db::mongo::mongo_create_index,
                db::mongo::mongo_drop_index,
                redis_mod::redis_connect,
                redis_mod::redis_disconnect,
                redis_mod::redis_scan,
                redis_mod::redis_get,
                redis_mod::redis_set_ttl,
                redis_mod::redis_exec,
                kafka::kafka_connect,
                kafka::kafka_disconnect,
                kafka::kafka_topics,
                kafka::kafka_create_topic,
                kafka::kafka_delete_topic,
                kafka::kafka_consume,
                kafka::kafka_tail,
                kafka::kafka_stop_tail,
                kafka::kafka_produce,
                kafka::kafka_groups,
                mqtt::mqtt_connect,
                mqtt::mqtt_disconnect,
                mqtt::mqtt_subscribe,
                mqtt::mqtt_unsubscribe,
                mqtt::mqtt_publish
                $(, $extra)*
            ]
        };
    }

    #[cfg(feature = "e2e")]
    let builder = builder.invoke_handler(handlers!(e2e::e2e_script, e2e::e2e_log, e2e::e2e_exit, e2e::e2e_snapshot));
    #[cfg(not(feature = "e2e"))]
    let builder = builder.invoke_handler(handlers!());

    builder.run(tauri::generate_context!()).expect("error while running DevKit");
}
