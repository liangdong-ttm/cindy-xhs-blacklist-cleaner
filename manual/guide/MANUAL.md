# 小红书黑名单清理操作手册

## 核心流程

1. 先调用 `xhs_blacklist_device_status` 检查本机 `adb` 与已连设备。
   - 若返回 `ADB_NOT_FOUND`，可引导用户先在 Cindy「设置 → 自动操作」开启 Android 自动化（或由 Agent 调用宿主 `cindy_android` 的 `status` 检查本机环境），也可以手动传入 `adbPath`。
2. 确认用户已在手机端进入小红书 **设置 → 隐私设置 → 黑名单** 后，调用 `xhs_blacklist_inspect_screen` 核实列表行与按钮结构。
3. 首次运行必须先以 `mode: "dry_run"`、`maxInspect: 10` 试跑，核验详情页双信号（`用户已注销` + `小红书号：(null)`）后再执行 `mode: "clean"`。
4. 面对接近 1500 人的大规模黑名单，建议引导用户在插件工作台面板运行：面板支持后台轮询进度、随时暂停以及跨轮次跳过已核验活跃账号缓存，不消耗模型 Token。

## 风控与异常处理

- 返回 `RISK_CONTROL_DETECTED`：立刻停止，等待用户在手机上手动处理验证或休息后再继续。
- 返回 `SUSPECTED_REVIEW`：仅命中单一信号（如缺小红书号或名称未匹配），遵循 Fail-Closed 不自动移除，展示给用户确认。
- 若某版本小红书 UI 结构变化导致行或按钮识别不准，请以 `includeXml: true` 调一次 `xhs_blacklist_inspect_screen` 获取脱敏节点结构用于校准。
