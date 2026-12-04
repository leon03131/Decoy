use std::path::PathBuf;
use std::process::Command;

fn main() {
    // The decoy process is a tiny standalone exe compiled here and embedded in the app.
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
    let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let target = std::env::var("TARGET").expect("TARGET");
    let status = Command::new(rustc)
        .arg("stub/stub.rs")
        .args([
            "--edition",
            "2021",
            "-D",
            "warnings",
            "-O",
            "-C",
            "panic=abort",
            "-C",
            "strip=symbols",
        ])
        .arg("--target")
        .arg(&target)
        .arg("-o")
        .arg(out.join("stub.exe"))
        .status()
        .expect("failed to run rustc for the stub");
    assert!(status.success(), "stub build failed");
    println!("cargo:rerun-if-changed=stub/stub.rs");
    println!("cargo:rerun-if-env-changed=RUSTC");
    println!("cargo:rerun-if-env-changed=TARGET");
    tauri_build::build()
}
