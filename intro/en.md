# XHS Blacklist Cleaner (v1.2.0)

Dual-engine (**macOS iPhone Mirroring** + **Android ADB**) workbench to find and safely unblock deactivated accounts when your Xiaohongshu blacklist approaches the 1,500-user limit.

## Dual-Engine Support

- **macOS + iPhone Mirroring**: Uses native Apple Vision OCR, `screencapture`, CoreGraphics continuous trackpad scrolling, and RGB toggle color verification—no cable, no jailbreak, no third-party dependencies.
- **Android / Emulator (ADB)**: Zero-dependency Node worker driving `adb` directly (auto-detecting Cindy-managed `adb`, Android SDK, or `PATH`).

## Accuracy-First Dual-Signal Verification & 5-Step Unblock Flow

Because deactivated profiles do not show an "Unblock" option in the top-right `...` menu, the plugin follows Xiaohongshu's real working path:

1. Scan the blacklist list and capture list-row evidence screenshots.
2. Open the profile and require **both** **`用户已注销`** AND **`小红书号：(null)`** (fail-closed on single-signal matches to block spoofed nicknames).
3. Tap **发私信** (Message) → tap top-right **`...`** → toggle **加入黑名单** OFF (red → grey) and return cleanly to the blacklist.

## Quick Start

1. Open macOS **iPhone Mirroring** (grant Screen Recording & Accessibility) or connect an Android device/emulator.
2. Navigate Xiaohongshu to **Me → Settings → Privacy → Blacklist**.
3. Open this plugin's console tab, click **1. Scan & Build Report (Read-Only)** to review sorted deactivated accounts with screenshots, then check targets and run **2. Delete Selected**.
