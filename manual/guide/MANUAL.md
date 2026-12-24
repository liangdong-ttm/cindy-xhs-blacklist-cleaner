# 小红书黑名单清理操作手册（v1.2.0）

## 支持引擎

1. **`iphone_mirror`（macOS 15+ 推荐 iPhone 用户）**：
   - 依赖系统自带「iPhone 镜像」窗口，底层通过随包 `node/iphone-mirror.swift` 调用 `screencapture`、Apple Vision 中文 OCR 与 CoreGraphics 连续触控板滚动实现，零外部依赖、零 AI Token 消耗。
   - 首次调用会自动将 `iphone-mirror.swift` 编译缓存至临时目录（约 5–10 秒），后续单帧识别耗时约 100–250ms。
   - 需在 macOS「系统设置 → 隐私与安全性」中为 Cindy / 终端授予「屏幕录制」与「辅助功能」权限，且保持「iPhone 镜像」窗口可见（不最小化）。
2. **`adb`（Android 真机 / 电脑模拟器）**：
   - 自动复用 Cindy 托管 `android-platform-tools`、Android SDK 或系统 `PATH` 中的 `adb`。
   - 小米/红米 MIUI/HyperOS 需在开发者选项额外开启「USB 调试（安全设置）」，否则 `input tap` 会报 `INJECT_EVENTS`。

## 核心流程

1. 先调用 `xhs_blacklist_device_status`（`driver: "auto" | "iphone_mirror" | "adb"`）检查镜像窗口权限或已连 Android 设备。
2. 确认手机已停留在小红书 **我 → 设置 → 隐私设置 → 黑名单** 后，调用 `xhs_blacklist_inspect_screen` 只读核实当前页识别与列表行。
3. 首次运行必须先以 `mode: "scan"`、`maxInspect: 10` 只读扫描，核验详情页双信号（`用户已注销` + `小红书号：(null)`）后再执行清理。
4. 1500 人大规模黑名单强烈建议在插件工作台面板运行：支持列表+详情页截图采集、已注销自动置顶审核、勾选后批量删除、导出独立 HTML/JSON 报告以及跨轮次活跃账号缓存断点续跑。

## 风控与异常处理

- 返回 `RISK_CONTROL_DETECTED`：立刻停机，等待用户在手机上手动处理验证或休息后再继续。
- 返回 `SUSPECTED_REVIEW`：仅命中单一信号（如缺小红书号或名称未匹配），遵循 Fail-Closed 不自动移除，留给用户人工勾选确认。
- iPhone 镜像窗口若被遮挡或锁屏，会触发画面识别失败并自动停止，恢复解锁后可直接断点续跑。
