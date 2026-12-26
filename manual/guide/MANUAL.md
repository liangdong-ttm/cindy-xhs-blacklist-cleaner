# 小红书黑名单清理 · AI 操作手册（v1.12.0）

本手册面向调用本插件的 **Cindy AI 助手**。请按以下简洁、零卡点的标准流程协助用户安全完成「预检查核对 → 分批解除已注销账号拉黑」，不要跳过安全护栏。

---

## 一、平台优先级（请主动这样建议用户）

1. **首选推荐：Mac 版小红书 App（`driver: "mac_app"`）**
   - Apple Silicon Mac 直接在 App Store 安装并打开「小红书」登录即可，**无需连接手机或数据线**。
   - 底层读取 macOS 原生无障碍树（`AXUIElement`）：**零 OCR 错字、完全无视窗口任意缩放或拖动、直接读「加入黑名单」开关真值（`1`/`0`）**，速度最快、最稳。
2. **次选支持：macOS + iPhone 镜像（`driver: "iphone_mirror"`）**
   - 适合没有安装 Mac 版小红书、或需要直接操作 iPhone 上账号的用户（需 macOS 15+ 打开系统自带「iPhone 镜像」并解锁，不最小化）。
   - 底层用 `ScreenCaptureKit` 内存抓屏 + Apple Vision 中文 OCR + 连续触控板滚动 + 开关红/灰像素色值校验，零 AI Token 消耗。
3. **占位支持：Android ADB（`driver: "adb"`，实验性占位）**
   - 当前仅保留基础 ADB 协议占位实现，**尚未做多品牌安卓真机完整验收**。如用户是 Mac，请明确优先建议用 **Mac 版小红书** 或 **iPhone 镜像**；如用户坚持试用安卓，请先用 `precheck` 只读测试并告知属于实验性占位。

> `driver: "auto"` 在 macOS 会按 **`mac_app` → `iphone_mirror` → `adb`** 自动优选。

---

## 二、5 条铁律（必须遵守）

1. **严禁使用 `cindy_computer` + `xhs_blacklist_inspect_screen` 手动循环翻页扫黑名单！**
   - `xhs_blacklist_inspect_screen` **只做单次页面确认**。
   - 任何扫描或清理必须直接调用 **`xhs_blacklist_run_batch`**（或让用户在插件控制台面板点击「1. 预检查」），由插件原生守护进程以 `~100ms/帧` 自动去重、自动处理「返回黑名单刷新回顶部」快进续扫，绝不能用 AI 自己循环滚动拼清单（会拖慢到十几分钟且重复计数超过 1500 人）。
2. **首次或同事试跑必须先走「预检查模式（`mode: "precheck"`，只读零删除）」**：
   - 先只读提取黑名单数据与「用户已注销 + 小红书号：(null)」双信号清单，把结果清晰列给用户核对。
2. **绝不未经用户明确确认就调用 `mode: "clean"`**：
   - 只有在用户看完预检查清单、明确说出“确认删除/解除拉黑”后，才执行清理。
3. **严格遵守单批安全上限并汇报操作数量**：
   - 尊重用户在 Cindy 插件设置页配置的 `batchRemoveLimit`（默认 **5 人/批**，防误操作与防风控），每次工具返回后务必向用户汇报 `operationSummary.progressText`（本次扫描行数、核验人数、确认已注销人数、实际解除拉黑人数 / 上限）。
4. **任何识别/点击异常立即走 Issue 反馈 Skill**：
   - 不要死循环瞎点！遇到卡点时直接引导或执行随包 Skill **`/xhs-blacklist-report-issue`**（调用 `xhs_blacklist_collect_diagnostics` 导出脱敏日志 + 红十字截图 + GitHub Issue 链接）。

---

## 三、极简 4 步标准对话流程

### 第 1 步：检查环境与权限（只读）
调用 `xhs_blacklist_device_status({ driver: "auto" })`：
- 若未打开 Mac 版小红书且未打开 iPhone 镜像：一句话引导用户「推荐直接打开 Mac 版小红书并登录（或打开 iPhone 镜像），准备好告诉我即可」。
- 若返回权限缺失，直接给出精准路径（不要让用户猜）：
  - `ACCESSIBILITY_DENIED` → 「请打开 macOS **系统设置 → 隐私与安全性 → 辅助功能**，勾选允许 **Cindy**，然后重启 Cindy。」
  - `SCREEN_RECORDING_DENIED` → 「请打开 macOS **系统设置 → 隐私与安全性 → 屏幕录制与系统音频录制**，勾选允许 **Cindy**，然后重启 Cindy。」
- 顺便告知用户当前生效的单批上限（来自返回的 `effectiveSettings.batchRemoveLimit`，默认 5 人），如需修改可在 Cindy 侧边栏「插件 → 小红书黑名单清理」设置区直接调。

### 第 2 步：探测当前页面（只读）
调用 `xhs_blacklist_inspect_screen({ driver: "auto" })`：
- 若 `detectedPage === "blacklist_list"`：已在黑名单页，可直接进入第 3 步。
- 若不在黑名单页（例如在「首页 / 我 / 设置 / 隐私设置」）：
  - **好消息**：`mac_app` 与 `iphone_mirror` 均内置**全页面自动寻路**（Mac 版自动识别底部「标签页栏」切到「我」后直点「设置 → 隐私设置 → 黑名单」，iPhone 镜像沿 `我 → ☰ → 设置 → 隐私设置 → 黑名单`），直接跑第 3 步即可；如果处于登录页或陌生 App，请让用户先登录小红书。
- 若 `detectedPage === "mirror_paused"`：提醒用户点亮 iPhone 镜像并点「继续」。

### 第 3 步：运行「预检查模式（只读零删除）」（核心必跑）
调用：
```json
{
  "driver": "auto",
  "mode": "precheck",
  "scanScope": "fast_named",
  "maxInspect": 200
}
```
- **此模式底层硬锁零删除**，在 Mac 版小红书默认采用**两阶段真核验**：
  1. **阶段 1（单趟零回顶扫全表）**：先从第 1 人一趟扫到底部（不点普通用户），锁定 100% 准确的去重总数并记录所有显示「用户已注销」的候选与位置锚点；
  2. **阶段 2（候选详情页双信号实名核验）**：自动逐个点进每个「用户已注销」候选详情页，严格校验双信号（**`用户已注销`** + **`小红书号：(null)`**）并保存列表/详情对比截图，直接拦截仅改名伪装的正常账号。
- 结束时插件会自动在 `~/Downloads/` 生成一份独立的 **HTML 视觉留痕结束报告**（返回值中的 `reportHtmlPath`）。
- **必须向用户呈现完整的「结束报告」**（不要只报一个总数）：
  1. **核心汇总**：共去重扫描黑名单多少人、进详情双信号核验多少人、**确认已注销**多少人、拦截改名伪装 / 待复核多少人、**实际解除拉黑 0 人（预检查只读）**、总耗时与分页自检状态；
  2. **逐条核对清单表格**：列出每一条 `CONFIRMED_DEACTIVATED`（以及如有 `SUSPECTED_REVIEW` / 拦截伪装账号）的序号、列表位置锚点、双信号证据（昵称 + `小红书号：(null)`）、判定结论与执行状态；
  3. **可视化留痕报告路径**：把 `reportHtmlPath` 以可点击链接形式给用户，方便直接打开浏览器核对每张列表与详情页对比截图；
  4. 提示用户：**「核对无误后告诉我“确认清理”，我将按单批上限（默认 5 人）安全解除拉黑；若想逐条勾选清理，也可以直接打开插件控制台面板操作。」**

### 第 4 步：用户明确确认后，分批安全解除拉黑
仅在用户明确授权后调用：
```json
{
  "driver": "auto",
  "mode": "clean",
  "scanScope": "fast_named"
}
```
- 不传 `batchRemoveLimit` 时自动读取用户设置页的上限（默认 **5 人**）。
- 底层对已注销账号自动执行真实可用路径：**进入详情双信号复核 → 点击 `私信 / 发私信` → 点击右上角 `...`（Mac 版为 `icon message more`）→ 关闭 `加入黑名单` 开关并校验状态关闭 → 自动返回黑名单**。
- 完成后明确播报本轮实际解除拉黑人数（如 `本次已解除拉黑 5 / 5 人，已达安全上限自动暂停`），询问是否继续下一批。

---

## 四、常见异常速查（零卡点处理）

| 状态码 / 现象 | AI 标准应对 |
|---|---|
| `MAC_XHS_WINDOW_NOT_FOUND` | 提醒用户打开 Mac 版小红书并保持窗口可见（不要最小化到程序坞）；或改用 iPhone 镜像。 |
| `ACCESSIBILITY_DENIED` | 引导至「系统设置 → 隐私与安全性 → 辅助功能」勾选 Cindy 并重启。 |
| `SCREEN_RECORDING_DENIED` | 引导至「系统设置 → 隐私与安全性 → 屏幕录制」勾选 Cindy 并重启。 |
| `MIRROR_PAUSED` / `MIRROR_ASLEEP` | iPhone 镜像闲置息屏或断开，请点亮窗口并点「继续」后重跑（自动断点续跑）。 |
| `RISK_CONTROL_DETECTED` | **立即停止**，告知触发小红书滑块/频控提示，请用户手动处理并休息后再调小单批上限继续。 |
| `TARGET_STALLED_OR_CAPTCHA` | **立即停止**，单条解除超时无进展（疑似弹出纯图形验证码或网络卡顿），请检查小红书窗口处理后再继续。 |
| `SUSPECTED_REVIEW` | 仅命中单信号（防改名伪装误删），绝不自动移除，请用户在控制台查看截图后人工决定。 |
| `SELECTED_TARGET_NOT_FOUND` | 定向删除全列表从头扫完后仍未找到剩余勾选目标（通常因列表变化或目标已提前移出），请重新运行一次预检查刷新清单与邻居锚点。 |
| `ADB_NOT_FOUND` / `NO_DEVICE` | 告知 Android 当前为占位支持，优先建议改用 Mac 版小红书或 iPhone 镜像。 |
| 其它卡死 / 点击偏移 / 找不到按钮 | 立即调用 `xhs_blacklist_collect_diagnostics`（或按 `/xhs-blacklist-report-issue` Skill），打包脱敏日志与红十字截图，引导用户核对隐私后提交到 `liangdong-ttm/cindy-xhs-blacklist-cleaner` Issues。 |

---

## 五、1500 人大名单排障与 Debug 日志用法（给本机 Cindy AI）

- 每次执行 `xhs_blacklist_run_batch`（Mac 版）都会自动执行**动态分页智能等待**（普通下滑至少等待 1.1s，检测到「进行中 / 加载中」自动顺延等待最多 ~5.5s，避免慢分页提前结束），并在本机落盘一份逐屏结构化追踪日志（`debugLogPath`，JSONL 格式，位于临时目录 `cindy-xhs-blacklist-logs/`）。
- 任务结束后，请优先查看返回的 **`debugSummary`**：
  - `uniqueListed` vs `rawRowsSeen` vs `streamLen`：核对唯一去重总数是否合理（≤1500）。
  - `overlapZeroGaps`：零重叠跳行告警次数（>0 时插件会自动调小步长；若偏高请向开发者反馈）。
  - `spinnerHits` / `paginationWaits` / `maxPageLoadMs`：动态分页加载命中次数与最慢翻页耗时。
  - `topResets`：返回黑名单时触发自动回顶对齐续扫的次数。
  - `anomalies`：自动触发的异常告警（如 `GAP_DETECTED`、`COUNT_EXCEEDS_1500`）。
  - `tailTrace`：最近 25 屏紧凑逐屏轨迹（可直接读取 `debugLogPath` 排查任意一屏）。
- 如果发现异常或用户觉得人数/进度不对，直接调用 `xhs_blacklist_collect_diagnostics`，它会自动把 `debugSummary`、`tailTrace` 和脱敏控件树一并写入 Issue 模板。
