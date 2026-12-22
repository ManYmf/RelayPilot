use std::fmt::Write;
use std::{env, fs, path::Path};

fn collect(root: &Path, dir: &Path, body: &mut String) {
    let mut files = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    files.sort();
    for file in files {
        assert!(!file.is_symlink());
        if file.is_dir() {
            collect(root, &file, body);
            continue;
        }
        let name = file.strip_prefix(root).unwrap().to_str().unwrap().replace('\\', "/");
        let mime = match file.extension().and_then(|ext| ext.to_str()) {
            Some("html") => "text/html; charset=utf-8",
            Some("js" | "mjs") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("webp") => "image/webp",
            Some("woff2") => "font/woff2",
            Some("woff") => "font/woff",
            Some("ttf") => "font/ttf",
            Some("json") => "application/json",
            Some("wasm") => "application/wasm",
            _ => "application/octet-stream",
        };
        writeln!(body, "{name:?} => Some(({mime:?}, include_bytes!({file:?}))),").unwrap();
    }
}

fn main() {
    let web = Path::new("../../../.buildcache/preview-web")
        .canonicalize()
        .expect("Build the preview frontend first");
    assert!(web.join("index.html").is_file());
    println!("cargo:rerun-if-changed={}", web.display());
    let mut body = String::from("fn asset(path: &str) -> Option<(&'static str, &'static [u8])> { match path {\n");
    collect(&web, &web, &mut body);
    body.push_str("_ => None } }\n");
    fs::write(Path::new(&env::var_os("OUT_DIR").unwrap()).join("web.rs"), body).unwrap();
    let icon = "../../src-tauri/icons/icon.ico";
    println!("cargo:rerun-if-changed={icon}");
    tauri_winres::WindowsResource::new()
        .set("ProductName", "RelayPilot 4.0 Preview")
        .set("FileDescription", "RelayPilot 4.0 Offline Preview")
        .set_icon(icon)
        .set_manifest(r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
        <dependency><dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly></dependency>
        <application xmlns="urn:schemas-microsoft-com:asm.v3"><windowsSettings>
        <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
        </windowsSettings></application></assembly>"#)
        .compile().unwrap();
}
