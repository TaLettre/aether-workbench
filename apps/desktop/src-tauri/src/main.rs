#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

struct Server(Mutex<Option<Child>>);

impl Server {
    fn stop(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                drop(child.stdin.take());
                for _ in 0..30 {
                    if let Ok(Some(_)) = child.try_wait() { return; }
                    std::thread::sleep(Duration::from_millis(100));
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}
impl Drop for Server {
    fn drop(&mut self) { self.stop(); }
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let exe = app.path().resource_dir()?.join("server").join("aether-api.exe");
            let mut bytes = [0u8; 32];
            getrandom::fill(&mut bytes).map_err(|_| "无法创建本机会话")?;
            let key = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
            let mut cmd = Command::new(&exe);
            cmd.env("AETHER_SESSION", &key)
                .env("AETHER_HOME", std::env::var_os("AETHER_HOME")
                    .map(std::path::PathBuf::from)
                    .unwrap_or(app.path().app_local_data_dir()?.join("data")))
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);
            let mut child = cmd.spawn()?;
            let output = child.stdout.take().ok_or("无法读取工作台端口")?;
            let server = Server(Mutex::new(Some(child)));
            let (tx,rx) = mpsc::channel();
            std::thread::spawn(move || {
                let mut stream = BufReader::new(output);
                let mut line = String::new();
                let _ = stream.read_line(&mut line);
                let _ = tx.send(line);
                let _ = std::io::copy(&mut stream, &mut std::io::sink());
            });
            let port:u16 = rx.recv_timeout(Duration::from_secs(45))?.trim().parse()?;
            let host = format!("http://127.0.0.1:{port}");
            let url = format!("{host}/_start/{key}").parse()?;
            app.manage(server);
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Aether · 数据分析工作台")
                .inner_size(1360.0, 850.0)
                .min_inner_size(900.0, 600.0)
                .on_document_title_changed(|window,title| {
                    if title.ends_with(" · Aether") { let _ = window.set_title(&title); }
                })
                .on_navigation(move |url| url.origin().ascii_serialization()==host || url.scheme()=="blob")
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Aether 启动失败");
    app.run(|handle,event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(server)=handle.try_state::<Server>() {server.stop();}
        }
    });
}
