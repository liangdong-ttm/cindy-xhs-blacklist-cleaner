# cindy-xhs-blacklist-cleaner

面向 **Cindy** 用户的「小红书黑名单清理控制台」开源插件（支持 **Mac 版小红书 App（最推荐）**、**macOS + iPhone 镜像** 与 **Android ADB** 三引擎）：**默认「预检查模式（只读零删除）」提取核对数据与双信号截图清单（CSV / HTML / JSON）→ 人工核对勾选 → 按单次安全上限（默认 5 人）经私信开关安全解除拉黑**，并随包附带 **GitHub Issue 反馈引导 Skill**。

## 三引擎对比与优势（v1.5.0）

| 引擎 | 适用设备 | 原理与核心优势 |
|---|---|---|
| **Mac 版小红书 App**（`mac_app` · 首选推荐） | Apple Silicon Mac（App Store 版小红书） | **原生 macOS 无障碍树（`AXUIElement`）+ `ScreenCaptureKit` 留痕截屏**：0 错字精确读文本、实时获取控件绝对坐标**完全无视窗口缩放/拖动与分辨率变化**、直接读取「加入黑名单」`AXCheckBox` 开关真值（`1` → `0`），单次全量预检查仅数秒 |
| **macOS + iPhone 镜像**（`iphone_mirror` · 次选） | iPhone + macOS 15+ | 常驻 Swift 守护进程 + `ScreenCaptureKit` GPU 内存直抓（~25ms）+ Apple Vision 中文 OCR（~101ms）+ 连续触控板滚动 + 开关红/灰 RGB 色值校验 |
| **Android ADB**（`adb` · 实验性占位） | Android 真机 / 安卓模拟器 | 保留基础 ADB `uiautomator` 占位支持（尚未做多品牌真机完整验收，Mac 用户请优先使用 Mac 版或 iPhone 镜像） |

## 核心安全护栏与测试协作

- **一等公民「🔍 预检查模式（默认只读零删除）」**：首次使用或发给同事试跑时，底层硬锁绝不执行任何解除拉黑操作，仅提取全部黑名单数据与「用户已注销 + 小红书号：(null)」双信号截图证据，支持一键 **导出 CSV 核对表 / HTML 留痕报告 / JSON**。
- **Cindy 插件设置页可配单次上限（默认 5 人）**：内置 `3 / 5 / 10 / 20` 快捷档位与自定义 `1–50`，控制台与对话工具实时展示 `本次已操作 / 单批上限`，达限立即自动停机。
- **全页面容错自动寻路**：无论停在首页 / 我 / 侧边栏 / 设置 / 隐私设置，都能自动找回「黑名单」列表页并留痕。
- **随包 Issue 反馈引导 Skill（`/xhs-blacklist-report-issue`）**：测试同学遇到问题时，点击控制台「导出问题诊断包」或在 Cindy 对话输入 `/xhs-blacklist-report-issue`，自动收集脱敏环境信息、本轮操作数量、运行日志与红十字截图，核对隐私后提交到 [GitHub Issues](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues)。

## 安装与测试

1. 前往 [Releases](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/releases) 下载最新的 `xhs-blacklist-cleaner-*.cindy` 导入 Cindy 插件页。
2. 优先打开 **Mac 版小红书**（无需手机）并登录；首次运行先点 **「1. 预检查模式（只读提取核对清单）」** 核对无误后再分批清理。
3. 本地回归测试（26/26）：

```sh
node --test tests/*.test.cjs
```
