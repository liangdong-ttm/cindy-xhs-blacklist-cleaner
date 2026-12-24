# XHS Blacklist Cleaner (v1.4.0)

Dual-engine Xiaohongshu blacklist cleaner for **Cindy** (**macOS + iPhone Mirroring** and **Android ADB**): configure a safe per-batch cap (default **5 unblocks/batch**) in Cindy Plugin Settings, inspect live red-crosshair visual audit screenshots in the console, and use the bundled `/xhs-blacklist-report-issue` Skill to package sanitized logs & screenshots for GitHub Issues if anything goes wrong.

## Highlights (v1.4.0)

- **Configurable Safety Caps (Default 5/Batch)**: Set max unblocks per batch (default 5) and max profile checks (default 30) directly in Cindy Plugin Settings; live operation counts (`checked / limit`, `unblocked / limit`) are shown in both the console and tool responses.
- **Self-Healing Xiaohongshu Navigation**: Automatically finds its way back along `Home → Me → ☰ Sidebar → Settings → Privacy → Blacklist` if started from another tab or after an accidental back overshoot.
- **Verified Deactivated Account Flow**: Handles full-width/half-width `(null)` OCR variants with copy-icon noise, requiring dual signals (`用户已注销` + `小红书号：(null)`), then unblocks via `发私信 → top-right ... → toggle 加入黑名单 OFF` with RGB switch verification.
- **Bundled Issue Reporter Skill**: Invoke `/xhs-blacklist-report-issue` or click **Export Diagnostics** in the console to generate a local folder of sanitized logs, screenshots, and a pre-filled [GitHub Issue](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues).
