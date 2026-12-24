# cindy-xhs-blacklist-cleaner

面向 **Cindy** 用户的「小红书黑名单清理控制台」开源插件（支持 **macOS + iPhone 镜像** 与 **Android ADB** 双引擎）：**设置单次安全人数上限（默认 5 人）→ 扫描生成带截图证据的置顶报告 → 人工审核勾选 → 按小红书真实 5 步路径安全解除拉黑**，全链路红十字截图留痕，并随包附带 **GitHub Issue 反馈引导 Skill** 方便测试者一键提交问题。

## 核心特性（v1.4.0）

| 能力 | 说明 |
|---|---|
| **Cindy 设置页可配单次人数上限** | 默认单次最多解除拉黑 **5 人**（支持 3/5/10/20 快捷档位与自定义 1–50）、单次核验上限 **30 人**；控制台与对话工具同步生效并实时展示「本次已操作 / 上限」数量，避免误操作或风控。 |
| **双引擎高速执行** | **macOS + iPhone 镜像**（常驻 Swift + `ScreenCaptureKit` 内存抓屏 ~25ms + Apple Vision 中文 OCR ~101ms + 内存零重抓裁剪 <6ms + 开关红/灰 RGB 像素校验，零外部依赖、零 AI Token 消耗）；**Android ADB**（零依赖直调本机/Cindy 托管 `adb`）。 |
| **真实「用户已注销」5 步路径** | 黑名单列表 → 详情页双信号校验（`用户已注销` + `小红书号：(null)`，兼容全角括号与复制图标 OCR 噪声）→ 点击 `发私信` → 点击动态对齐的右上角 `...` → 关闭 `加入黑名单` 开关（红变灰 / `已解除拉黑` 提示校验）。 |
| **全页面容错自动寻路** | `detectXiaohongshuPage` + `navigateToBlacklist` 状态机自动识别 `首页 / 我 / 侧边栏 / 设置 / 隐私设置 / 陌生弹窗`，跑偏时自动沿 `首页 → 我 → ☰ → 设置 → 隐私设置 → 黑名单` 找回。 |
| **全链路红十字截图留痕** | 列表屏、点击行红十字、详情核验、点发私信、点右上角 `...`、关闭开关前/后与自动寻路每一步实时流式输出到控制台，并支持一键导出自包含 HTML / JSON 报告。 |
| **随包 Issue 反馈引导 Skill** | 安装插件后自动获得 `/xhs-blacklist-report-issue` Skill（及控制台「导出问题诊断包」按钮）：测试者遇到问题时一键导出脱敏环境信息、操作数量、运行日志与最近留痕截图，核对隐私后引导提交至 [GitHub Issues](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues)。 |

## 安装与测试指南（给测试同学）

1. 前往 [Releases](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/releases) 下载最新的 `xhs-blacklist-cleaner-*.cindy`，拖入或导入到 Cindy「插件」页并启用。
2. 在插件详情页的 **设置区** 确认单次解除拉黑人数上限（首次测试建议保持默认 **5 人** 或调为 **3 人**）。
3. iPhone 用户在 Mac 打开系统自带「iPhone 镜像」并授予屏幕录制与辅助功能权限；Android 用户连接 USB 调试（小米/红米需开「USB 调试（安全设置）」）。
4. 打开插件控制台，先点击 **「1. 扫描生成报告（只读）」** 查看置顶的「确认已注销（双信号）」清单与截图；核对无误后勾选少量账号点击 **「2. 删除选中账号」**。
5. **遇到问题如何反馈**：在 Cindy 对话中直接输入 `/xhs-blacklist-report-issue`（或说「小红书黑名单插件出问题了，帮我提 issue」），插件会自动打包日志、操作数量和关键截图，协助你提交到 [Issues](https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues)。

## 本地开发与回归测试

```sh
node --test tests/*.test.cjs
```
