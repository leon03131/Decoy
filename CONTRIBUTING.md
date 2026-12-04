# Contributing to Decoy

Thanks for helping out. Bug reports, ideas, translations and code are all welcome.

## Before you start

- Search the [issues](../../issues) to see whether your problem or idea is already there.
- For bigger changes, open an issue first so we can agree on the direction before you spend time on it.

## Reporting a bug

Use the **Bug report** template and include your Windows version, the Decoy version, the game you tried and what
Discord showed. If a decoy is not recognized, please say whether the game appears with executables in the library
and how long you waited (detection can take about 15 seconds).

## Translations

See [docs/TRANSLATING.md](docs/TRANSLATING.md). A new language is one JSON file plus, optionally, a translated README.
Most existing translations are machine-made, so fixing a wrong or awkward phrase in your own language is very welcome.

Run `npm run check-locales` before opening the pull request. Missing base translations are warnings (the app falls
back to English); `npm run check-locales -- --strict` turns a missing base key into an error and is useful when you
intend to update all languages. It does not require optional plural variants (`key.one`, `key.few`, ...), so strict
mode does not mean every language has every variant. If you touched a README translation, regenerate the language
bars with `npm run readme-langs` and then run `npm run check-readmes`.

## Development

Prerequisites: Node.js `^20.19.0 || >=22.12.0` (the range in `package.json`), stable Rust (MSVC), the Visual Studio
C++ build tools and the WebView2 runtime.

```bash
npm ci
npm run tauri dev
```

Before you open a pull request, run the main checks CI runs:

```bash
npm run check-locales -- --strict
npm run check-readmes
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo check --manifest-path src-tauri/Cargo.toml

# the decoy stub is not a Cargo target, so fmt/clippy/check above do not cover it
rustfmt --edition 2021 --check src-tauri/stub/stub.rs
rustc --edition 2021 -D warnings --emit=metadata -o "$TEMP/decoy-stub-check.rmeta" src-tauri/stub/stub.rs
```

The project has no separate unit or UI test suite, so these checks plus a manual run of the app are how a change is
verified. The direct `rustfmt` and `rustc` commands only matter when you touch the stub; they write a temporary
`.rmeta` outside the repository.

To build an installer for your own use, run `npm run build:local`. It turns off only the creation of updater
artifacts: the updater in the app stays active and trusts the official public key, so an official release can replace
a locally built copy. To keep the build, turn off *Automatic updates* and do not press *Check now*, *Download* or
*Restart and update* for an official release.

### Guidelines

- Keep the change focused; one topic per pull request.
- Match the style of the surrounding code (formatting, naming, comment density).
- Localizable text — sentences, labels, tooltips, notifications and errors — goes through the locale files
  (`src/locales`), never hard-coded in a component. Product and game names (Discord, Decoy, Windows), executable
  names, file paths, `PID`, key names such as `Ctrl` + `K`, and symbols such as arrows or separators are technical
  and stay as they are.
- Add every new base key to **both** `en.json` and `ru.json`; `ru.json` is the reference and `en.json` is the
  fallback. CI runs the validator with `--strict`, so a new base key must also reach the other language files before
  the pull request can pass. Optional plural variants are different: they are extra keys such as `key.one` or
  `key.few`, and a language may keep only the base string; neither the validator nor `--strict` requires every
  variant. Numeric variables are passed raw as numbers in `{n}`/`{count}` and formatted with the selected language's
  number format — do not pre-format digits or separators in the translation.
- Do not add dependencies lightly; the app is small on purpose.
- Do not add anything that uses a user's Discord token, automates accepting or completing quests, or touches the
  Discord client. That is out of scope for this project.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
