---
id: batch-quota-and-popup-boundary
name: 分批配额、缓存免扣与设置面板边界检查
enabled: true
when: 改动涉及分批翻译调度、每批条数配置校验、缓存查表入队或设置面板（含页内居中卡片与独立小窗）时跑
trigger_paths: ["src/content/**", "src/shared/storage.ts", "src/shared/messages.ts", "src/background/index.ts", "src/popup/**", "manifest.json"]
---

## 查什么
核查自动翻译分批配额控制、24 小时缓存命中与手动入口免扣名额、`batchSize` 正整数校验持久化、启动配置竞态以及设置面板（含页内居中卡片与独立小窗）范围边界，防止限流失控、死锁、非法配置覆盖旧值或面板范围膨胀。

## 检查步骤
1. **缓存命中、重入与手动入口免扣配额**：检查 `src/content/index.ts` 与 `src/content/batch-scheduler.ts`，确认命中内存缓存或 24h 持久化缓存（含待命列表唤醒时命中缓存）、同 `tweetId` 虚拟列表重挂载/重复节点合并，以及单帖手动点击「重试」（`retryTweet`）、手动大模型重翻与 X Article 手动翻译，均不会额外扣减当前自动批次 `N` 条新翻名额。
2. **DOM 顺序批量查表与防乱序**：检查 `scanArticles()` 是否按 DOM 顺序提取新候选并通过 `persistentCache.getMany()` 批量查表；若存在多次扫描或分块查表，确认采用串行化扫描或按扫描序号提交配额，防止后扫到的下方帖子先返回而抢占首批名额。
3. **尾部续翻、重置与防死锁/防连环翻**：检查批次未满时是否按实际条数立即入队（不死等凑满 `N` 条）；停在页面前半段时不提前续翻；批次满额后仅在当前批最后 3~5 条进入可视区（当 `N < 4` 时按 `Math.max(1, N - 1)` 适配尾窗以排除首帖防首屏误触）、用户已向下滚动后待命帖进屏或继续有效向下滚动后视口内存在可见待命帖，或当前批尾部全部脱离 DOM（`!isConnected`）且待命帖进屏时解锁下一批；唤醒待命列表前先清理 `!isConnected` 节点；小批量（如 `N = 3`）首屏静止时存在防连环续翻守卫；SPA 切页与总开关重开（`stop()`/`start()`）重置批次配额与待命列表；若新增 `scroll` 等事件监听器，必须在 `stop()` 中对称移除。
4. **`batchSize` 严格校验、启动竞态与热更新语义**：
   - 检查 `parseBatchSize`、弹窗输入处理、后台消息处理（如 `SET_BATCH_SIZE`）、存储写入（如 `writeBatchSize`）与 `storage.onChanged`：**字符串输入**须严格匹配 `/^[1-9]\d*$/`（不放行首尾空格、前导零、`0`、负数、小数、`1e3`、`+10`、空值或非数字）且转换后满足 `Number.isSafeInteger(n) && n >= 1`；**数值输入**须满足 `typeof v === 'number' && Number.isSafeInteger(v) && v >= 1`；其他类型一律拒绝并沿用旧有效值。
   - 检查弹窗快速连续输入是否存在并发写乱序保护（如串行写队列或最新值合并，防止先发旧合法值后落盘覆盖新值，而非仅丢弃旧回调 UI 状态）。
   - 检查 `bootstrap()` 并行读取 `enabled` 与 `batchSize` 是否拆分独立更新标志，防止单个键的变更误吞另一个键的初始值。
   - 检查运行中修改合法 `batchSize` 是否仅影响后续新批次（不回溯截断或丢弃当前已在途批次任务），且未显式固定 `maxPendingQueue` 时队列容量至少覆盖 `Math.max(50, batchSize)`。
5. **设置面板范围防火墙与安全边界**：
   - **PRD 永久禁区**：检查 `src/popup/*`、`src/content/settings-modal.ts` 与 `manifest.json`，严禁引入翻译源切换、展示模式切换、缓存时长调整或手动清空缓存按钮、目标语言选择、自定义提示词/风格、博主黑白名单、字数/费用统计、自定义译文字体配色、独立完整设置页入口（含 `options_page`/`options_ui`）、外部 `http(s)://` 字体/样式/脚本或 `innerHTML`。
   - **允许的已确认能力**：允许设置面板包含已定稿的 **总开关**、**每批最大翻译条数** 与 **离线语言包**（常用语种下拉 + 状态 + 下载按钮 + 实时进度条），以及移除 `action.default_popup` 以支持 `x.com` 页内居中 Shadow DOM 模态卡片与非 X 页居中独立小窗兜底（不因页内设置卡片/独立小窗兜底新增额外权限）。
   - **阶段门控项**：仅当本次审查意图锚点或工单未纳入 OpenAI 兼容模型配置时，不得提前引入第 4 块 OpenAI 配置区；Wave 3 正式纳入后放行，第 4 块细则与 `optional_host_permissions` 由 `openai-config-and-permission-guard` 核查。

## 不查什么（防误报）
- 不要求在未认领对应波次需求的改动中提前实现 Chrome 内置离线翻译兜底、OpenAI 兼容模型配置与「大模型重翻」、折叠帖原地自动展开或 X Article 长文手动按钮。
- 直接调用 `controller.handleArticleVisible(article)` 的单帖兼容路径使用 `persistentCache.get()` 属刻意兼容 Wave 1 / `T2-1` 单测与在位编辑/过期重检，不按“未使用 `getMany`”报错。
- 阅读页→阅读页 SPA 切页时保留 `observedArticles`（防旧页未卸载节点重新入队）属既有设计规则，不按“未重置观察集”报错。
- 弹窗使用 `type="text" inputmode="numeric"` 属刻意规避原生 `type="number"` 吞掉字母与科学计数法的行为，不按“应改用 `type="number"`”报错。
- 当前批次尚未有任何帖子消耗新翻名额时，用新读到或更新的合法 `batchSize` 初始化该批上限，不视为“回溯修改已开始批次”。
- Base URL 输入框静态示例文案 `placeholder="https://api.openai.com/v1"` 不视为外部网络资源引用。

## 严重级别
- `high`：缓存命中、同 `tweetId` 重挂载/重复节点或手动入口错误扣减自动配额；非法 `batchSize` 被写入覆盖旧值；虚拟列表快滚卸载或跳过尾部导致永久死锁；小批量首屏静止无限连环续翻；设置面板并发写乱序导致旧合法值后落盘覆盖新值；新增事件监听器未卸载泄漏；设置面板（含页内居中卡片与独立小窗）使用 `innerHTML`。
- `medium`：`scanArticles()` 未通过 `getMany()` 批量查表，或并发/分块查表乱序抢占首批名额；未满 `N` 条死等不翻；停在前半段提前续翻；唤醒待命前未清理 `!isConnected` 节点；SPA 切页/总开关重开未重置批次；`bootstrap()` 共用更新标志导致竞态；`batchSize > 50` 被队列旧上限截断；热改 `batchSize` 回溯影响已开始的当前批；设置面板（含页内居中卡片与独立小窗）出现 PRD 永久禁区项、未纳入当前波次的 OpenAI 配置区或外部 `http(s)://` 资源。
- `low`：非法输入缺少可读校验提示，或提示文案与实际校验规则不符。
