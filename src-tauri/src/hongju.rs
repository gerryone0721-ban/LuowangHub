//! 底部「红剧」栏目（红果短剧）的后端桥接：
//! - 桌面端：启动随安装包附带的 JVM 伴生服务（runtime/hongju-server.jar），经本地 HTTP 转发；
//! - Android：转发到 HongjuPlugin.kt，由 Kotlin 侧复用同一套服务层。
use serde_json::{json, Value};
#[cfg(not(target_os = "android"))]
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "android"))]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
#[derive(Clone)]
pub struct HongjuAndroid(pub PluginHandle<tauri::Wry>);

#[cfg(not(target_os = "android"))]
pub struct HongjuDesktop {
    pub base: String,
    pub init_error: Option<String>,
    pub child: Mutex<Option<std::process::Child>>,
    pub ready: Arc<AtomicBool>,
    pub start_error: Arc<Mutex<Option<String>>>,
    pub client: reqwest::Client,
}

#[cfg(not(target_os = "android"))]
async fn wait_ready(
    init_error: Option<String>,
    ready: Arc<AtomicBool>,
    start_error: Arc<Mutex<Option<String>>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        if let Some(err) = init_error {
            return Err(err);
        }
        for _ in 0..120 {
            if ready.load(Ordering::SeqCst) {
                return Ok(());
            }
            if let Some(err) = start_error.lock().ok().and_then(|g| g.clone()) {
                return Err(err);
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
        Err("红剧服务启动超时，请稍后重试".into())
    })
    .await
    .map_err(|e| format!("红剧服务启动任务失败：{e}"))?
}

#[cfg(not(target_os = "android"))]
fn probe_health(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;
    let Ok(sock) = format!("127.0.0.1:{port}").parse::<std::net::SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&sock, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n");
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).unwrap_or(0);
    let text = String::from_utf8_lossy(&buf[..n]);
    text.contains("200")
}

#[cfg(not(target_os = "android"))]
pub fn start_desktop(app: &tauri::AppHandle) -> HongjuDesktop {
    use std::process::{Command, Stdio};
    use tauri::Manager;

    let make_err = |msg: String| -> HongjuDesktop {
        HongjuDesktop {
            base: String::new(),
            init_error: Some(msg),
            child: Mutex::new(None),
            ready: Arc::new(AtomicBool::new(false)),
            start_error: Arc::new(Mutex::new(None)),
            client: reqwest::Client::new(),
        }
    };

    // 先找一个本机空闲端口
    let port = match std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()) {
        Ok(addr) => addr.port(),
        Err(e) => return make_err(format!("分配本地端口失败：{e}")),
    };

    let Ok(exe) = std::env::current_exe() else {
        return make_err("无法定位程序目录".into());
    };
    let Some(exe_dir) = exe.parent() else {
        return make_err("无法定位程序目录".into());
    };
    let runtime = exe_dir.join("runtime");
    let jar = runtime.join("hongju-server.jar");
    if !jar.is_file() {
        return make_err("缺少红剧服务组件（runtime/hongju-server.jar）".into());
    }
    let state_file = app
        .path()
        .app_data_dir()
        .map(|d| d.join("hongju_account.json"))
        .unwrap_or_else(|_| std::env::temp_dir().join("luowang_hongju_account.json"));
    if let Some(parent) = state_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    #[cfg(target_os = "windows")]
    let java = {
        let bundled = runtime.join("jre").join("bin").join("java.exe");
        if bundled.is_file() {
            bundled
        } else {
            std::path::PathBuf::from("java")
        }
    };
    #[cfg(not(target_os = "windows"))]
    let java = std::path::PathBuf::from("java");

    let mut cmd = Command::new(&java);
    cmd.arg("-jar")
        .arg(&jar)
        .arg("--port")
        .arg(port.to_string())
        .arg("--state")
        .arg(&state_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return make_err(format!("启动红剧服务失败：{e}")),
    };

    // 后台等待服务就绪，不阻塞窗口创建与首屏
    let ready = Arc::new(AtomicBool::new(false));
    let start_error = Arc::new(Mutex::new(None::<String>));
    {
        let ready = ready.clone();
        let start_error = start_error.clone();
        std::thread::spawn(move || {
            for _ in 0..80 {
                if probe_health(port) {
                    ready.store(true, Ordering::SeqCst);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            if let Ok(mut guard) = start_error.lock() {
                *guard = Some("红剧服务启动超时，请稍后重试".into());
            }
        });
    }

    HongjuDesktop {
        base: format!("http://127.0.0.1:{port}"),
        init_error: None,
        child: Mutex::new(Some(child)),
        ready,
        start_error,
        client: reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .timeout(std::time::Duration::from_secs(75))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new()),
    }
}

#[cfg(not(target_os = "android"))]
pub fn stop_desktop(app: &tauri::AppHandle) {
    use tauri::Manager;
    let child = app
        .try_state::<HongjuDesktop>()
        .and_then(|state| state.child.lock().ok().and_then(|mut guard| guard.take()));
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[tauri::command]
pub async fn hongju_api(
    app: tauri::AppHandle,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let payload = payload.unwrap_or_else(|| json!({}));
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        let state = app.state::<HongjuAndroid>();
        // Kotlin 插件直接 resolve 成 JSON 对象（JSObject(rawJson)），与桌面 HTTP 返回同构。
        state
            .0
            .run_mobile_plugin_async::<Value>(
                "api",
                json!({ "action": action, "payload": payload.to_string() }),
            )
            .await
            .map_err(|e| format!("红剧服务调用失败：{e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri::Manager;
        let state = app.state::<HongjuDesktop>();
        wait_ready(state.init_error.clone(), state.ready.clone(), state.start_error.clone()).await?;
        let mut body = payload;
        if let Some(obj) = body.as_object_mut() {
            obj.insert("action".into(), Value::String(action));
        } else {
            body = json!({ "action": action });
        }
        let resp = state
            .client
            .post(format!("{}/api/hj", state.base))
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|e| format!("红剧服务连接失败：{e}"))?;
        let text = resp
            .text()
            .await
            .map_err(|e| format!("读取红剧服务响应失败：{e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("红剧服务返回格式异常：{e}"))
    }
}

#[tauri::command]
pub async fn hongju_video_base(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        let state = app.state::<HongjuAndroid>();
        let reply: Value = state
            .0
            .run_mobile_plugin_async("videoBase", json!({}))
            .await
            .map_err(|e| format!("红剧视频中继不可用：{e}"))?;
        reply
            .get("base")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| "红剧视频中继返回格式异常".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri::Manager;
        let state = app.state::<HongjuDesktop>();
        wait_ready(state.init_error.clone(), state.ready.clone(), state.start_error.clone()).await?;
        Ok(format!("{}/video?id=", state.base))
    }
}
