# XHS Blacklist Cleaner (v1.5.0)

Tri-engine Xiaohongshu blacklist cleaner for **Cindy**: **Mac Xiaohongshu App (Recommended · Native macOS Accessibility, window-resize independent)**, **macOS iPhone Mirroring**, and **Android ADB**. Defaults to **Precheck Mode (Read-Only, Zero Unblocks)** so you or your teammates can extract and review a CSV/HTML verification report first before unblocking anything.

## Highlights (v1.5.0)

- **Mac Xiaohongshu App Native AX Engine**: Reads live `AXUIElement` nodes (`黑名单`, `用户已注销`, `小红书号：(null)`, `私信`, `icon message more`, and exact `AXCheckBox` switch value `1/0`) at any window size or monitor layout, paired with `ScreenCaptureKit` red-crosshair audit screenshots.
- **Read-Only Precheck Mode + CSV Checklist**: Hard read-only lock extracts every blacklist row and verifies deactivated accounts with dual-signal proof without unblocking anyone; export CSV/HTML/JSON for manual review.
- **Per-Batch Safety Cap (Default 5) & Bundled Issue Reporter Skill**: Configure limits directly in Cindy Plugin Settings; invoke `/xhs-blacklist-report-issue` to collect sanitized logs & screenshots for [GitHub Issues](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues).
