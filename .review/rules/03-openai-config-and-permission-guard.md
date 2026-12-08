---
id: openai-config-and-permission-guard
name: OpenAI 兼容模型配置、动态权限与后台代理安全检查
enabled: true
when: 改动涉及 OpenAI 兼容多模型配置校验与持久化、主题持久化、optional_host_permissions 动态权限申请、后台 Chat Completions / GET /models 代理探活与推理控制，或设置面板「模型」标签页时跑
trigger_paths: ["manifest.json", "src/shared/storage.ts", "src/shared/errors.ts", "src/shared/messages.ts", "src/shared/openai-config.ts", "src/shared/cache.ts", "src/background/**", "src/popup/**", "src/content/settings-modal.ts", "src/content/index.ts", "src/content/renderer.ts", "src/content/openai-codec.ts"]
---

## 查什么
核查 OpenAI 兼容多模型管理（`POST /chat/completions` 与 `GET /models`）的最小动态主机权限、Base URL / API Key / 缺项与多模型库安全校验、V1→V2 读时迁移与原子双写、防冲突单字段推理控制与 400/422 脱敏映射、跨进程用户手势（user gesture）权限申请及独立小窗降级、防乱序持久化，以及 V2 设置面板「模型」Tab 密钥掩码复位与视觉/交互安全边界。

## 检查步骤
1. **最小权限与 URL / API Key / 缺项校验**：
   - 检查 `manifest.json`：`permissions` 保持 `["storage", "alarms"]`，`host_permissions` 仅保留 `x.com` / `twitter.com` / `api.x.com`，仅在 `optional_host_permissions` 放行 `https://*/*`、`http://localhost/*`、`http://127.0.0.1/*`；不把全网权限放入 `host_permissions`。
   - 检查 `src/shared/openai-config.ts`：`baseUrl` 在 `trim()` 与 `new URL()` 前先拒绝 ASCII 控制字符（`U+0000`–`U+001F`、`U+007F`），去首尾空白后要求以 `https://` 或 `http://` 开头（防缺 `//` 写法），去末尾 `/` 后仅放行 `https:` 远程地址与本机 `http://localhost` / `http://127.0.0.1`；拒绝非回环明文 `http:`、含 `?`/`#`（含空尾缀）、内嵌凭据（含空用户名 `@`）、含 `*` 通配符主机名（防拼出 `https://*/*`）、尾随点主机名（如 `http://localhost.`）及方括号 IPv6 字面量（如 `http://[::1]`，提示改用 `http://127.0.0.1` 或 `http://localhost`）。
   - 检查 `toHostPermissionOrigin`：返回 `${protocol}//${hostname}/*`，显式剥离端口号（不得使用 `url.host`）。
   - 检查 `apiKey`：`trim()` 前先拒绝 ASCII 控制字符（`U+0000`–`U+001F`、`U+007F`，含 `\r`/`\n`），去首尾空白后拒绝超出 ISO-8859-1（码点 `> 0xFF`）的字符，违者返回可读中文错误且零网络请求。
   - 检查缺项与完整度校验：三项任一为空时 `isOpenAIConfigComplete` 返回 `false`；点击「测试连接」明确指明缺失字段且零 `permissions.request` / 零 `fetch`；`model` 一律按 `trim() === ''` 判定缺失（“含控制字符不记为缺失”仅适用于 `baseUrl` 与 `apiKey`）；`validateOpenAIConfigForListModels` 先验 `isPlainObject` + `isBlankConfigField`（确保 `'\n'` 报 `OPENAI_INVALID_*` 而非 `OPENAI_NOT_CONFIGURED`），再复用 `baseUrl` 与 `apiKey` 校验；后台 `TEST_OPENAI_CONNECTION` 与 `LIST_OPENAI_MODELS` 亦须复核。
2. **端点规范化、V1→V2 迁移与防乱序持久化**：
   - 检查存储键：`STORAGE_KEYS.OPENAI_CONFIG`（`'xat_openai_config'`）、`STORAGE_KEYS.OPENAI_MODELS`（`'xat_openai_models'`）与 `STORAGE_KEYS.THEME`（`'xat_theme'`）均不以 `'xat_cache:'` 开头，与 24h 缓存清理隔离；`initializeDefaultState` 保持仅初始化 `[ENABLED, BATCH_SIZE]`。
   - 检查端点拼接：`toChatCompletionsUrl` 路径已以 `/chat/completions` 结尾时原样使用，否则直接追加 `/chat/completions`，不擅自插入 `/v1`；`toModelsUrl` 规范化后若以 `/chat/completions` 结尾用 `slice` 替换为 `/models`，已以 `/models` 结尾原样返回，否则追加 `/models`（同样不擅自插入 `/v1`）；不实现旧版 `/completions`（非 `/chat/completions`）或 `/responses`。
   - 检查多模型库校验、迁移与双写：
     - `validateOpenAIModelsStoreForSave` 严格校验 `version === 2`、`profiles.length <= MAX_OPENAI_MODEL_PROFILES (20)`、每条 `id` 在 `trim` 前无 ASCII 控制字符且非空唯一、`reasoning` 为合法 `OpenAIReasoningMode`、`name` 在 `trim` 前无控制字符（留空回退 `model || '默认模型'`）；`baseUrl`/`apiKey` 复用 `validateOpenAIConfigForSave` 语义（仅拒非空非法语法，允许老用户半残 `migrated-v1` 共存不卡死保存新模型）；空数组 `activeId` 为 `null`，非空未命中归一 `profiles[0].id`。
     - `parseStoredOpenAIModelsStore` 在 `rawModels` 为合法 `version === 2` 对象时逐条清洗并跳过单条损坏项（不丢整库，且空数组 `[]` 不复活旧 V1）；否则若 `rawLegacyConfig` 有任一非空字段则无缝迁移为 `migrated-v1` 并设为激活；无数据时返回 `EMPTY_OPENAI_MODELS_STORE` 浅拷贝。
     - `writeOpenAIModelsStore` 通过单次 `writeStorage` 原子双写 `xat_openai_models` 与 `xat_openai_config`（无可用存储区抛 `Error('Storage area unavailable')`）。
   - 检查防乱序写入与显式保存语义：后台 `SET_OPENAI_MODELS` 与 `SET_OPENAI_CONFIG` 均经 `runStorageWriteInOrder` 串行排队并推进共享到达/提交序号，且**不把**网络 `fetch` 或 `permissions.request` 放进写链（保留 `SET_OPENAI_CONFIG` 兼容）；前端采用显式「保存模型 / 取消」与 Popconfirm 二次确认删除，关闭浮层、收起编辑或切回「常规」Tab 不将未提交草稿覆写到已保存模型库，仅复位密钥掩码；显式 `{ ok: false }` 不回退直写本地存储；支持 `chrome.storage.onChanged` 跨窗口/跨标签页同步（不覆盖正在编辑的草稿）。
   - 检查初始化与降级：`GET_OPENAI_MODELS` / `GET_OPENAI_CONFIG` 异步加载不阻塞总开关与每批最大翻译条数解锁；Node 无 `chrome` 环境读取安全返回空配置/空库。
3. **后台代理、防冲突单字段推理控制、GET /models 与防密钥泄露**：
   - 检查所有 OpenAI HTTP 请求仅在 `src/background/**` 执行，内容脚本与设置面板不直连外部大模型地址。
   - 检查 `src/background/openai-client.ts` Chat Completions 代理：`fetch` 强制 `redirect: 'error'`、`credentials: 'omit'` 与 `cache: 'no-store'`；请求体在 `{ model, messages }` 之外按 `buildReasoningRequestFields` 附带至多**单一**可选推理字段（`'default'`/`undefined` 不附带；`'off'` 对 DeepSeek 目标附带 `{ thinking: { type: 'disabled' } }`、其余目标附带 `{ reasoning_effort: 'none' }`；`'minimal'|'low'|'medium'|'high'` 附带 `{ reasoning_effort: mode }`），**严禁同时发送 `thinking` 与 `reasoning_effort`**，且不强传 `temperature`/`max_tokens`；探活默认超时 `15s` 并覆盖 `fetch` 与响应体读取（前置检查 `signal?.aborted`，落败 `Promise.race` 挂 `.catch` 防未捕获拒绝，使用流式 `TextDecoder('utf-8')` 防跨分片截断中文）。
   - 检查响应流与错误映射：`401`/`403`/`5xx`/3xx/非 JSON 及非 `400/402/404/429`（以及未附带推理参数时的 `422`）的非 `200` 响应直接取消响应体；`400`/`402`/`404`/`429`（及附带推理参数时的 `422`）在有界（`≤ 16KB`）与共享超时/Abort 下读取 JSON（超限或超时调用 `reader.cancel()`），先判 `404`/`400 + model_not_found`，再在 `(status === 400 || status === 422)` 且本次附带推理参数时（排除非空且不含 `reasoning_effort|thinking` 的 `error.param`）用受限固定正则检查 `[message, param, code, type]` 映射到 `OPENAI_UNSUPPORTED_THINKING_OFF` / `OPENAI_UNSUPPORTED_REASONING`，其余区分 `402` 或 `429 + insufficient_quota`、普通 `429` 与一般 `400`；HTTP `200` 校验非 HTML/合法 JSON plain object、无顶层 `error`（仅允许缺失或 `null`/`undefined`/`false`），且从 `choices[0].message.content` 提取非空白文本，忽略 `reasoning_content`。
   - 检查 `listOpenAIModels`（`GET /models`）：使用 `Authorization: Bearer`、`redirect: 'error'`、`credentials: 'omit'`、`cache: 'no-store'`、`15_000ms` 共享超时、`512KB` 有界读取；无顶层 `error`（仅允许缺失或 `null`/`undefined`/`false`，其余一律拒收）；要求 `Array.isArray(parsed.data)`（允许空数组 `[]`）；跳过空或含控制字符的 `id`，去重并截断至 `MAX_OPENAI_LISTED_MODELS (1000)`（超限时置 `truncated: true`）；错误经 `formatOpenAIErrorMessage(..., { action: 'list_models' })` 脱敏格式化。
   - 检查 `src/background/index.ts`：异步消息分支保持同步返回 `true`；`handleMessage` 新增依赖作为可选第 4 参数；`TEST_OPENAI_CONNECTION` 在 `skipSave !== true` 且探活成功后经 `runStorageWriteInOrder` 落盘规范化配置后再响应（落盘失败不得误报“配置已保存”），在 `skipSave === true` 时跳过 `testSeq`、降级写盘与成功后写盘；成功回包不回传明文 `apiKey`。
   - 检查脱敏与错误解耦：使用独立 `OpenAIErrorCode`（不修改免费层 `ErrorCode`）；所有 `warn` 日志、错误返回与 UI 文案严禁包含 `apiKey`、`Authorization` 头、原始外部/运行时异常 `message` 或原始响应体；前端在缺少结构化 `openaiError` 时仅显示固定脱敏中文文案，不直接渲染原始 `res.error`。
4. **跨进程 `user gesture` 同步权限申请与小窗降级闭环**：
   - 检查独立小窗（`mode === 'window'`）：点击「获取模型」、编辑内「测试连接」或列表行快捷「测试」同步校验通过后，在任何 `await` 之前同步调用 `permissions.request({ origins: [originPattern] })`（不前置 `await contains`）；拒绝（`false`）或抛错时零 `fetch`；允许后再发 `LIST_OPENAI_MODELS` 或 `TEST_OPENAI_CONNECTION`，后台仍通过 `permissions.contains`（带 `try/catch`）复核。
   - 检查 `x.com` 页内卡片（`mode === 'modal'`）：点击上述按钮同步校验通过后，在任何 `await` 之前同步发送 `LIST_OPENAI_MODELS` 或 `TEST_OPENAI_CONNECTION`（`requestPermission: true`）；后台通过共用 `acquireOriginPermission` 在 `onMessage` 首个同步 tick 内（零前置 `await`）调用 `permissions.request`（同时捕获同步 throw 与异步 reject）：
     - `false` → 返回 `OPENAI_PERMISSION_DENIED`，零 `fetch`；
     - 非 `user gesture` 异常 → 仅记脱敏 `errorName`，返回 `OPENAI_PERMISSION_DENIED`，零 `fetch` 且**不弹小窗**；
     - `user gesture` 异常 → **先 `await permissions.contains`**（带 `try/catch`）；为 `true` 直接继续不弹小窗；为 `false` 且为非 `skipSave` 探活时先落盘配置，对 `LIST_OPENAI_MODELS` 与 `skipSave === true` 探活**不覆写已保存模型库**，复用共享并发去重锁（`openingFallbackPromise`，带 `try/catch`）打开/聚焦精确 `popupUrl`（零 query 参数、不含 `apiKey`）居中独立小窗，返回 `OPENAI_PERMISSION_NEEDS_GESTURE`（带 `action`/`skipSave` 对应纯中文提示）且零 `fetch`。
5. **V2「模型」Tab UI 边界、纯中文推理控制、密钥掩码复位与矮屏适配**：
   - 检查「模型」Tab 构成：允许包含多模型列表（切换启用、快捷测试、编辑、非红钮 Popconfirm 二次确认删除）、`OPENAI_PRESET_ENDPOINTS` 快捷填入（从 `src/shared/openai-config.ts` 导入，UI 零硬编码 `https://`）、接口地址、默认掩码密钥（支持临时查看/隐藏）、模型名 +「获取模型」选择面板（`listSeq` 防过期回包、默认 `isLikelyChatModelId` 过滤、`models.length > 0 && chatCount === 0` 自动展开 `显示全部`、搜索、`truncated` 截断轻提示、保留手动输入）、单一纯中文 6 档推理下拉（`默认（跟随模型）`/`关闭思考`/`极低`/`低`/`中`/`高`）、「测试连接」（传 `skipSave: true`）与显式「保存模型 / 取消」。
   - **UI 红线**：严禁在 UI 文案或 DOM 中出现 `thinking` / `reasoning_effort` / `none` 等英文推理参数名或 JSON 预览条；严禁使用实心红色删除按钮；总开关关闭时「模型」Tab 仍可编辑与测试连接。
   - 检查密钥掩码复位：`resetApiKeyVisibilityElements(root)` 使用稳定属性选择器 `[data-xat-secret-input="true"]` 与 `[data-xat-secret-toggle="true"]`；`src/content/settings-modal.ts` 监听 `<dialog>` 原生 `close` 事件（在 `dispose()` 解绑，且防快速重开后异步 `close` 误触发）并在 `close()` 做幂等兜底，确保经关闭按钮、`Esc` 或点击遮罩关闭浮层，以及 `pagehide`、收起/取消编辑与切回「常规」Tab 时均将密钥复位为 `type="password"`（含 `aria-pressed`/`aria-label`）；保留 `modal` 下 `apiKeyInput` 的 `paste`/`copy`/`cut` `stopPropagation()`。
   - 检查样式与窗口适配：`popup.css` 与 `SETTINGS_PANEL_CSS` 规范化换行符后内容完全一致；独立小窗 `openFallback()` 适配加宽后的 `FALLBACK_WIDTH = 556`、`FALLBACK_HEIGHT = 740`，矮屏时夹紧高度并保留多屏负坐标；`body` 支持 `overflow-y: auto`；末行 `.popconfirm` 与右列 `.paper-tooltip` 不被容器 `overflow: hidden` 裁切；`settings-modal.ts` 绝不修改宿主 `x.com` `<meta name="color-scheme">`。

## 不查什么（防误报）
- Base URL 输入框的静态示例文案 `placeholder="https://api.openai.com/v1"` 与 `src/shared/openai-config.ts` 中的 `OPENAI_PRESET_ENDPOINTS` 常量均不视为外部网络资源引用。
- 清空配置时向 `xat_openai_config` 写入 `{ baseUrl: '', apiKey: '', model: '' }`（而非调用 `storage.remove`）属刻意兼容仅含 `get`/`set` 的 `StorageAreaLike` 契约，不报错。
- `tests/t2-3-ui.test.ts` 比较 `popup.css` 与 `SETTINGS_PANEL_CSS` 前将 `\r\n` 统一为 `\n` 属适配跨平台换行差异，不视为放宽内容一致断言。
- `testing === true` 期间临时禁用编辑输入框属防并发操作保护，不视为违反“总开关关闭时仍可编辑”。
- 当较早到达的 `TEST_OPENAI_CONNECTION`（非 `skipSave`）在等待权限、网络探活或排队落盘期间，已有更新到达的 `SET_OPENAI_MODELS` / `SET_OPENAI_CONFIG` / `TEST_OPENAI_CONNECTION` 成功落盘时，后台按到达序号跳过旧配置的覆盖写入属刻意防旧值覆盖新值保护，不按“未落盘”报错。
- V2 显式「保存模型 / 取消」下，关闭浮层、收起表单或 `pagehide` 不自动保存未提交草稿属已确认设计，不按“未自动 flush 草稿”报错。

## 严重级别
- `high`：将全网权限放入 `host_permissions`；在内容脚本/面板直连外部大模型地址；未设 `redirect: 'error'` 导致跨源跳转泄露密钥；日志/错误返回/UI/小窗 URL/成功回包暴露明文 `apiKey`、`Authorization` 或原始响应体/原始上游错误字符串；请求体同时发送 `thinking` 与 `reasoning_effort`；`baseUrl` 放行非回环明文 `http:`、缺 `//` 协议、含 `*` 通配符主机名、尾随点主机名、内嵌凭据、控制字符、`?`/`#` 或 IPv6 方括号，或 `toHostPermissionOrigin` 保留端口号；`apiKey` 放行 `\r`/`\n`/控制字符或非 ISO-8859-1；`model` 仅含空白/控制字符绕过缺项检查并发起 `fetch`；`OPENAI_CONFIG`/`OPENAI_MODELS`/`THEME` 误以 `xat_cache:` 开头导致被缓存清理误删；`permissions.request` 前存在 `await` 破坏 `user gesture`；权限被拒、非 `user gesture` 异常或缺项时仍发起 `fetch`；`modal` 遇 `user gesture` 异常未先 `contains` 回查即误弹小窗，或 `LIST_OPENAI_MODELS` / `skipSave: true` 降级覆写已保存模型库；将 `fetch`/`permissions.request` 放进 `runStorageWriteInOrder` 阻塞存储写链；非法配置覆盖旧有效配置；并发保存缺少串行写链或序号保护；显式 `{ ok: false }` 仍回退直写本地存储；HTTP `200` HTML/空或纯空白 `content`/顶层 `{ error }` 误报成功；`GET /models` 缺少 `512KB` 有界读取或 `1000` 条上限截断。
- `medium`：擅自插入 `/v1` 破坏自定义路径，或实现旧版 `/completions`/`/responses`；`initializeDefaultState` 额外预写模型/主题键；`writeOpenAIModelsStore` 未原子双写或无存储区静默假成功；`parseStoredOpenAIModelsStore` 单条损坏丢整库或空 V2 库复活旧 V1；半残 `migrated-v1` 卡死保存新模型；探活/拉取缺 `15s` 超时、强传 `temperature`/`max_tokens` 或未设 `credentials: 'omit'`；`400/402/404/429` 或附带推理参数的 `422` 读体无 16KB 上界/无超时/未 `reader.cancel()`；未附带推理参数的 `422` 或 `401/403/5xx` 未取消响应体；推理报错正则误杀非推理 `error.param`；核心错误映射混淆或改动免费层 `ErrorCode`；仅含 `reasoning_content` 误判为有效 `content`；异步加载阻塞总开关与 `batchSize` 解锁；`permissions.contains` 缺少 `try/catch` 或降级弹窗未复用并发去重锁；`<dialog>` `close` 事件未监听、未在 `dispose()` 解绑或未防异步重入；关闭/收起/切 Tab/`pagehide` 未复位密钥掩码或误覆写已保存模型库；UI 出现 `thinking`/`reasoning_effort`/`none` 英文参数名、JSON 预览条或实心红删除按钮；总开关关闭时误禁用「模型」Tab；`popup.css` 与 `SETTINGS_PANEL_CSS` 实质内容不一致；矮屏未夹紧高度或把副屏负坐标硬夹为 `0`；修改宿主 `x.com` `<meta name="color-scheme">`；`handleMessage` 破坏前 3 参兼容性或异步 `onMessage` 分支未同步返回 `true`。
- `low`：错误中文提示不够明确；`body` 未显式设置 `overflow-y: auto`；`Promise.race` 落败分支未吸收拒绝或未用流式 `TextDecoder`；模型列表过期回包（`listSeq`）或全过滤自动展开缺失。
