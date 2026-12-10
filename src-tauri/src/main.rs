// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `devkit secret set|delete <name>`: scripted setup of keychain entries; the value is read from stdin.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("secret") {
        std::process::exit(devkit_lib::secret_cli(&args[2..]));
    }
    devkit_lib::run()
}
