## What does this change?

<!-- A short description and the reason for it. Link an issue if there is one. -->

## Checklist

- [ ] `npm run build` passes
- [ ] `npm run check-locales -- --strict` and `npm run check-readmes` pass
- [ ] `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` passes
- [ ] `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` passes
- [ ] `cargo check --manifest-path src-tauri/Cargo.toml` passes
- [ ] If `src-tauri/stub/stub.rs` changed, `rustfmt --edition 2021 --check src-tauri/stub/stub.rs` and `rustc --edition 2021 -D warnings --emit=metadata` pass
- [ ] New user-visible text is in `src/locales/ru.json` **and** `en.json` (and translated for `--strict` CI)
- [ ] I tested the change in the running app
