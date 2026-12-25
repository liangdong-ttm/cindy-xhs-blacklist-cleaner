# XHS Blacklist Cleaner (v1.6.0)

Safely identify and unblock deactivated accounts in your Xiaohongshu blacklist. Defaults to **Precheck Mode (Read-Only, Zero Unblocks)** so you can review the extracted CSV/HTML report first, then unblock in small capped batches (default **5/batch**).

## Recommended Setup (3 Quick Steps)

1. **Open Xiaohongshu (Mac App Recommended First)**:
   - **Recommended · Mac Xiaohongshu App**: Open RedNote/小红书 on Apple Silicon Mac—uses native macOS Accessibility (`AXUIElement`) so it works reliably at any window size without connecting a phone.
   - **Secondary · macOS iPhone Mirroring**: Use Apple's built-in iPhone Mirroring window on macOS 15+.
   - **Placeholder · Android ADB**: Experimental placeholder support only (not yet fully verified across devices).
2. **Run Precheck Mode (Read-Only, Zero Deletions)**:
   - Click **1. Precheck Mode** in the console (or ask Cindy to precheck your blacklist). Extracts all rows, verifies dual signals (`用户已注销` + `小红书号：(null)`), and exports CSV/HTML checklists without unblocking anyone.
3. **Review & Unblock Safely in Small Batches**:
   - Configure your per-batch cap in Plugin Settings (default **5 users/batch**), check verified items, and unblock via `私信 → ... → toggle 加入黑名单 OFF` with before/after visual proof.

## Need to Report a Bug?
Run `/xhs-blacklist-report-issue` in Cindy to package sanitized diagnostics & screenshots for [GitHub Issues](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues).
