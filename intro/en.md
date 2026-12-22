# XHS Blacklist Cleaner

Help free up slots when your Xiaohongshu blacklist approaches the 1,500-user limit by finding and unblocking deactivated accounts.

## Accuracy-First Dual-Signal Verification

Xiaohongshu's blacklist list does not show whether a blocked user has deactivated their account—you must open each user's profile page.

To prevent accidental unblocking of active users (including spoofed nicknames), strict dual-signal mode is enabled by default and requires **both**:
1. Profile name equals **`用户已注销`** (deactivated user);
2. Red ID displays **`小红书号：(null)`**.

Any single-signal ambiguity is marked for manual review (fail-closed) and never unblocked automatically.

## Quick Start

1. Connect an Android device with USB debugging enabled (or start an Android emulator).
2. Open Xiaohongshu and navigate to **Me → Settings → Privacy → Blacklist**.
3. Open this plugin's workbench via **Use** in Cindy's Plugins page.
4. Click **Inspect Screen** to verify row detection, then run **Dry-Run** on 10–20 users first.
5. Switch to **Verify & Unblock** for slow batched cleanup. Previously verified active users are cached locally so 1,500-user cleanup can resume across sessions.
