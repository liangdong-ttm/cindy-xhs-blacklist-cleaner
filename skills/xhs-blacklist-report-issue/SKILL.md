---
name: xhs-blacklist-report-issue
description: 当测试或使用「小红书黑名单清理」插件遇到识别失败、点击偏移、未找到按钮、风控中断或异常报错时，自动收集脱敏环境诊断信息与留痕截图，引导用户核对隐私后提交到 GitHub Issues。
---

# 小红书黑名单清理 · 问题诊断与 GitHub Issue 反馈引导

当测试者或用户反馈「小红书黑名单清理」插件出现任何问题（例如：已注销账号识别不到、点击位置偏移、私信页找不到右上角 `...`、聊天设置开关未关闭、自动寻路失败、报错停机等），按以下流程引导并协助提交高质量的 GitHub Issue 到公开仓库：

- 目标仓库：`liangdong-ttm/cindy-xhs-blacklist-cleaner`
- Issue 页面：`https://github.com/liangdong-ttm/cindy-xhs-blacklist-cleaner/issues/new`

## 执行步骤

### 1. 自动采集诊断包与现场截图（只读，不删人）
优先调用 `xhs-blacklist-cleaner` 插件提供的工具 `xhs_blacklist_collect_diagnostics`（通过 `ghost_call({ ghost_id: "xhs-blacklist-cleaner", tool: "xhs_blacklist_collect_diagnostics", args: { problemSummary: "<用户简述的问题>", captureLiveFrame: true } })`）。

- 如果该工具调用失败或插件当前未启用，先如实告知用户插件不可用，并请用户提供：
  1. 操作系统与引擎（macOS iPhone 镜像 / Android 机型）
  2. 插件版本号与单批上限设置
  3. 控制台日志或报错截图

成功调用 `xhs_blacklist_collect_diagnostics` 后，你会拿到：
- `bundleDir`：本地诊断包目录（含 `issue-body.md`、`diagnostics.json` 与最近操作留痕/当前屏幕截图 `.jpg`）
- `savedScreenshots`：自动保存的截图文件清单（含红十字点击落点图）
- `issueTitle`、`markdown`、`issueUrl`、`stats`、`env`

### 2. 向用户展示摘要并核对隐私（必做）
在提交任何信息到公开 GitHub 仓库前，**必须**先向用户清晰展示：
1. **本轮操作数量与异常摘要**：扫描行数、核验人数、解除拉黑人数 / 上限、停止原因（`stopReason`）与当前识别页面（`currentDetectedPage`）。
2. **截图与隐私提醒**：列出 `savedScreenshots` 的本地路径（如需可在回复中预览关键截图），提醒用户「目标仓库为公开仓库，截图和日志中如果包含你不希望公开的个人昵称/头像/小红书号，请先打码或跳过该张截图」。
3. **补充 1–2 句复现信息**：向用户确认以下信息（若用户已说明则直接填入，不重复追问）：
   - 当时原本预期做什么、实际卡在哪一步？
   - 手机小红书版本大致是最新的还是旧版？

### 3. 引导提交 GitHub Issue（二选一）
得到用户确认后，按用户当前环境提供最顺手的方式：

- **方式 A（用户已安装并连接 Cindy GitHub 插件，且明确授权直接代提）**：
  - 使用 `cindy-github` 插件在 `liangdong-ttm/cindy-xhs-blacklist-cleaner` 创建 Issue，正文填入完善后的 `markdown`（注意：纯文本先提交，如用户要把本地截图贴进 Issue，请提示用户在刚创建好的 Issue 网页评论框里直接拖入 `bundleDir` 里的截图文件即可）。
- **方式 B（默认通用，零门槛）**：
  - 直接给出：
    1. 预填好标题与正文的 GitHub 新建 Issue 链接（`issueUrl`）
    2. 完整可一键复制的 Markdown 正文（若超长截断时用 `issue-body.md`）
    3. 截图文件夹路径（`bundleDir`），提示用户打开链接后直接把文件夹里的关键截图拖进 GitHub 输入框，点击 **Submit new issue** 即可。

## 注意事项
- **绝不未经用户确认就向公开仓库提交 Issue**，也绝不主动上传未脱敏的私人账号截图。
- 如问题本身是明确的权限缺失（如 macOS 未开「屏幕录制 / 辅助功能」、小米未开「USB 调试（安全设置）」、iPhone 镜像处于「连接暂停」），先一步到位指导用户现场解决；确属插件 Bug 或新机型/新版小红书 UI 适配差异再提 Issue。
