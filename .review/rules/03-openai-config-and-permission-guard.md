---
id: openai-config-and-permission-guard
name: OpenAI 兼容模型配置、动态权限与后台代理安全检查
enabled: true
when: 改动涉及 OpenAI 兼容模型配置校验与持久化、optional_host_permissions 动态权限申请、后台 Chat Completions 代理探活/翻译或设置面板第 4 块时跑
trigger_paths: ["manifest.json", "src/shared/storage.ts", "src/shared/errors.ts", "src/shared/messages.ts", "src/shared/openai-config.ts", "src/shared/cache.ts", "src/background/**", "src/popup/**", "src/content/settings-modal.ts", "src/content/index.ts", "src/content/renderer.ts", "src/content/openai-codec.ts"]
---

## 查什么
核查 OpenAI 兼容模型（`POST /chat/completions`）的最小动态主机权限、Base URL / API Key / 缺项安全校验、后台代理防密钥泄露与假阳性防护、跨进程用户手势（user gesture）权限申请及独立小窗降级、防乱序持久化，以及设置面板第 4 块密钥掩码复位与矮屏适配边界。

## 检查步骤
1. **最小权限与 URL / API Key / 缺项校验**：
   - 检查 `manifest.json`：`permissions` 保持 `["storage", "alarms"]`，`host_permissions` 仅保留 `x.com` / `twitter.com` / `api.x.com`，仅在 `optional_host_permissions` 放行 `https://*/*`、`http://localhost/*`、`http://127.0.0.1/*`；不把全网权限放入 `host_permissions`。
   - 检查 `src/shared/openai-config.ts`：`baseUrl` 在 `trim()` 与 `new URL()` 前先拒绝 ASCII 控制字符（`U+0000`–`U+001F`、`U+007F`），去首尾空白后要求以 `https://` 或 `http://` 开头（防缺 `//` 写法），去末尾 `/` 后仅放行 `https:` 远程地址与本机 `http://localhost` / `http://127.0.0.1`；拒绝非回环明文 `http:`、含 `?`/`#`（含空尾缀）、内嵌凭据（含空用户名 `@`）、含 `*` 通配符主机名（防拼出 `https://*/*`）、尾随点主机名（如 `http://localhost.`）及方括号 IPv6 字面量（如 `http://[::1]`，提示改用 `http://127.0.0.1` 或 `http://localhost`）。
   - 检查 `toHostPermissionOrigin`：返回 `${protocol}//${hostname}/*`，显式剥离端口号（不得使用 `url.host`）。
   - 检查 `apiKey`：`trim()` 前先拒绝 ASCII 控制字符（`U+0000`–`U+001F`、`U+007F`，含 `\r`/`\n`），去首尾空白后拒绝超出 ISO-8859-1（码点 `> 0xFF`）的字符，违者返回可读中文错误且零网络请求。
   - 检查缺项与完整度校验：三项任一为空时 `isOpenAIConfigComplete` 返回 `false`；点击「测试连接」明确指明缺失字段且零 `permissions.request` / 零 `fetch`；`model` 一律按 `trim() === ''` 判定缺失（“含控制字符不记为缺失”仅适用于 `baseUrl` 与 `apiKey`）；后台 `TEST_OPENAI_CONNECTION` 亦须复核。
2. **端点规范化与防乱序持久化**：
   - 检查 `STORAGE_KEYS.OPENAI_CONFIG` 为 `'xat_openai_config'`（不以 `'xat_cache:'` 开头，与 24h 缓存清理隔离）；`initializeDefaultState` 保持仅初始化 `[ENABLED, BATCH_SIZE]`。
   - 检查 `toChatCompletionsUrl`：路径已以 `/chat/completions` 结尾时原样使用，否则直接追加 `/chat/completions`，不擅自插入 `/v1`；不实现旧版 `/completions`（非 `/chat/completions`）或 `/responses`（Wave 3 常驻约束）。
   - 检查前后台 `SET_OPENAI_CONFIG`：均拒绝写入非空非法 `baseUrl` 与非法 `apiKey`；前端在 `baseUrl` 或 `apiKey` 非法时编辑其他字段或清空另一字段，保留旧有效值（如 `lastValidBaseUrl` / `lastValidApiKey`），不覆盖旧有效配置；后台写入经 `runStorageWriteInOrder` 串行排队，且**不把**网络 `fetch` 或 `permissions.request` 放进写链；前端维护单调序号（如 `saveSeq`）与防抖期同步 `draftSeq` 防止旧回包与过期 fallback 覆盖新输入，显式 `{ ok: false }` 不回退直写本地存储；支持 `blur` 立即 flush 与 `chrome.storage.onChanged` 跨窗口/跨标签页同步（不覆盖正在编辑的草稿或测试中状态）。
   - 检查初始化与降级：`GET_OPENAI_CONFIG` 异步加载不阻塞总开关与每批最大翻译条数解锁；消息响应严格校验配置字段形状（如 `openaiConfig` 含 3 个 `string` 字段），Node 无 `chrome` 环境读取安全返回空配置、`writeOpenAIConfig` 无可用存储区时抛错而非静默假装成功。
3. **后台代理、防密钥泄露与 HTTP 200 假阳性防护**：
   - 检查所有 OpenAI HTTP 请求仅在 `src/background/**` 执行，内容脚本与设置面板不直连外部大模型地址。
   - 检查 `src/background/openai-client.ts`：`fetch` 强制 `redirect: 'error'`、`credentials: 'omit'` 与 `cache: 'no-store'`；探活请求体仅含 `{ model, messages }`（不强传 `temperature`/`max_tokens`）；探活默认超时 `15s` 并覆盖 `fetch` 与响应体读取（前置检查 `signal?.aborted`，落败 `Promise.race` 挂 `.catch` 防未捕获拒绝，使用流式 `TextDecoder('utf-8')` 防跨分片截断中文）。
   - 检查响应流与错误映射：`401`/`403`/`5xx`/3xx/非 JSON 及其他非 `400/402/404/429` 的非 `200` 响应（如 `405`/`408`/`422`/`204`）直接取消响应体；`400`/`402`/`404`/`429` 在有界（`≤ 16KB`）与共享超时/Abort 下读取 JSON（超限或超时调用 `reader.cancel()`），仅提取脱敏 `error.code`/`error.type` 区分 `402` 或 `429 + insufficient_quota`（额度不足）、普通 `429`（限流）、`404` 或 `400 + model_not_found`（地址或模型不可用）及其他 `400`；HTTP `200` 校验非 HTML/合法 JSON plain object、无顶层 `error`（即仅允许 `error` 缺失或为 `null`/`undefined`/`false`，其余一律拒收），且从 `choices[0].message.content`（字符串或 `[{ type: 'text', text }]`）提取非空白文本（`trim().length > 0`），忽略 `reasoning_content`。
   - 检查 `src/background/index.ts`：异步消息分支保持同步返回 `true`；`handleMessage` 新增依赖作为可选第 4 参数；探活成功后经 `runStorageWriteInOrder` 落盘规范化配置后再响应，落盘失败不得误报“配置已保存”；`TEST_OPENAI_CONNECTION` 成功回包不回传明文 `apiKey`。
   - 检查脱敏与错误解耦：使用独立 `OpenAIErrorCode`（不修改免费层 `ErrorCode`）；所有 `warn` 日志、错误返回与 UI 文案严禁包含 `apiKey`、`Authorization` 头、原始外部/运行时异常 `message` 或原始响应体；前端在缺少结构化 `openaiError` 时仅显示固定脱敏中文文案，不直接渲染原始 `res.error`。
4. **跨进程 `user gesture` 同步权限申请与小窗降级闭环**：
   - 检查独立小窗（`mode === 'window'`）：点击「测试连接」同步校验通过后，在任何 `await` 之前同步调用 `permissions.request({ origins: [originPattern] })`（不前置 `await contains` 或 `await flush`）；拒绝（`false`）或抛错时零 `fetch`；允许后发 `TEST_OPENAI_CONNECTION`，后台仍通过 `permissions.contains`（带 `try/catch`）复核。
   - 检查 `x.com` 页内卡片（`mode === 'modal'`）：点击「测试连接」同步校验通过后，在任何 `await` 之前同步发送 `TEST_OPENAI_CONNECTION`（`requestPermission: true`）；后台 `onMessage` 首个同步 tick 内（零前置 `await`）调用 `permissions.request`（同时捕获同步 throw 与异步 reject）：
     - `false` → 返回 `OPENAI_PERMISSION_DENIED`，零 `fetch`；
     - 非 `user gesture` 异常 → 仅记脱敏 `errorName`，返回 `OPENAI_PERMISSION_DENIED`，零 `fetch` 且**不弹小窗**；
     - `user gesture` 异常 → **先 `await permissions.contains`**（带 `try/catch`）；为 `true` 直接探活不弹小窗；为 `false` 先 `await` 经 `runStorageWriteInOrder` 将规范化配置落盘（如实记录 `configSaved`），再复用共享并发去重锁（如 `openingFallbackPromise`，带 `try/catch`）打开/聚焦精确 `popupUrl`（零 query 参数、不含 `apiKey`）居中独立小窗，返回 `OPENAI_PERMISSION_NEEDS_GESTURE` 且零 `fetch`。
5. **第 4 块 UI 边界、密钥掩码复位与矮屏适配**：
   - 检查第 4 块严格仅含：接口地址、密钥（默认 `type="password"` + 临时查看/隐藏切换）、模型名、「测试连接」按钮与反馈区；不新增预设服务商下拉、API 格式切换、模型拉取列表、独立“保存”或清空按钮（共享的 PRD 永久禁区、零 `innerHTML` 与零外部资源请求见 `batch-quota-and-popup-boundary`）。
   - 检查密钥掩码复位、草稿 flush 与反馈保护：`src/content/settings-modal.ts` 监听 `<dialog>` 原生 `close` 事件（在 `dispose()` 解绑，且防快速重开后异步 `close` 误触发）并在 `close()` 中做幂等兜底，确保关闭按钮、`Esc`、点击遮罩与非 `preserveDraft` 的 `refresh()` 均将密钥复位为 `type="password"`（含未就绪关闭时的按钮 `aria-pressed`/`aria-label`）；在 `close` 与独立小窗 `pagehide`（`dispose()` 之前）立即 flush 待保存合法草稿；小窗 `focus` 刷新传 `preserveDraft: true` 保留草稿与当前测试结果/错误提示；测试相关补写静默执行不覆盖测试中或报错文案；总开关关闭时第 4 块仍可编辑与测试连接。
   - 检查 `popup.css` 与 `SETTINGS_PANEL_CSS` 规范化换行符后内容完全一致；独立小窗 `openFallback()` 在矮屏时夹紧高度（如 `Math.min(FALLBACK_HEIGHT, Math.max(500, Math.floor(height - 64)))`），用夹紧后高度计算居中 `top` 并保留多屏负坐标；`body` 支持 `overflow-y: auto` 防止矮屏裁切。
6. **阶段门控**：
   - 仅当本次审查意图锚点或工单为 `T3-1`（未纳入 `T3-2`）时，不得修改 `src/content/renderer.ts`，不得提前引入推文旁「大模型重翻」按钮、`src/content/openai-codec.ts` 或 `llm` 缓存写入；`T3-2` 正式纳入后放行对应手动重翻代码。

## 不查什么（防误报）
- Base URL 输入框的静态示例文案 `placeholder="https://api.openai.com/v1"` 不视为外部网络资源引用。
- 清空配置时向 `xat_openai_config` 写入 `{ baseUrl: '', apiKey: '', model: '' }`（而非调用 `storage.remove`）属刻意兼容仅含 `get`/`set` 的 `StorageAreaLike` 契约，不报错。
- 独立小窗与页内卡片中「测试连接」在 `permissions.request` 之后按需异步静默 flush 合法草稿（而非在 `permissions.request` 之前 `await flush`）属刻意保护浏览器瞬态 `user gesture`，不按“未先等待保存完成”报错。
- `tests/t2-3-ui.test.ts` 比较 `popup.css` 与 `SETTINGS_PANEL_CSS` 前将 `\r\n` 统一为 `\n` 属适配 Windows `core.autocrlf=true` 检出差异，不视为放宽内容一致断言。
- `testing === true` 期间临时禁用第 4 块 3 个输入框属防探活期并发写覆写保护，不视为违反“总开关关闭时仍可编辑”。
- `T3-1` 阶段不包含推文旁「大模型重翻」按钮、折叠帖原地自动展开或 X Article 长文双按钮，不按“遗漏功能”报错。
- 当较早到达的 `TEST_OPENAI_CONNECTION` 在等待权限、网络探活或排队落盘期间，已有更新到达的 `SET_OPENAI_CONFIG` 或 `TEST_OPENAI_CONNECTION` 成功落盘时，后台按到达序号跳过旧配置的覆盖写入（返回 `openaiTest.configSaved: false` 或 `openaiError.configSuperseded: true`）属刻意防旧值覆盖新值保护，不按“探活成功/降级前未落盘”报错。

## 严重级别
- `high`：将全网权限放入 `host_permissions`；在内容脚本/面板直连外部大模型地址；未设 `redirect: 'error'` 导致跨源跳转泄露密钥；日志/错误返回/UI/小窗 URL/成功回包暴露明文 `apiKey`、`Authorization` 或原始响应体；`baseUrl` 放行非回环明文 `http:`、缺 `//` 协议、含 `*` 通配符主机名、尾随点主机名、内嵌凭据、控制字符、`?`/`#` 或 IPv6 方括号，或 `toHostPermissionOrigin` 保留端口号；`apiKey` 放行 `\r`/`\n`/控制字符或非 ISO-8859-1；`model` 仅含空白/控制字符绕过缺项检查并发起 `fetch`；`STORAGE_KEYS.OPENAI_CONFIG` 误以 `xat_cache:` 开头导致被缓存清理误删；`permissions.request` 前存在 `await` 破坏 `user gesture`；权限被拒、非 `user gesture` 异常或缺项时仍发起 `fetch`；`modal` 遇 `user gesture` 异常未先 `contains` 回查即误弹小窗，或未先落盘配置即弹小窗；将 `fetch`/`permissions.request` 放进 `runStorageWriteInOrder` 阻塞存储写链；非法 `baseUrl`/`apiKey` 覆盖旧有效配置；并发保存缺少串行写链或单调序号保护导致旧合法配置后落盘覆盖新值；显式 `{ ok: false }` 仍回退直写本地存储；HTTP `200` HTML/空或纯空白 `content`/顶层 `{ error }` 误报连接成功。
- `medium`：擅自插入 `/v1` 破坏自定义路径，或实现旧版 `/completions`/`/responses`；`initializeDefaultState` 额外预写 `xat_openai_config`；探活成功未落盘规范化配置或落盘失败仍误报已保存；探活缺 `15s` 超时、强传 `temperature`/`max_tokens` 或未设 `credentials: 'omit'`；`400/402/404/429` 错误体无 16KB 上界/无超时/未 `reader.cancel()`；`401/403/5xx`/非 `200` 未取消响应体；核心错误映射混淆（如 `402`/`429 + insufficient_quota` 与普通 `429`）或改动免费层 `ErrorCode`；仅含 `reasoning_content` 误判为有效 `content`；`GET_OPENAI_CONFIG` 阻塞总开关与 `batchSize` 解锁；`writeOpenAIConfig` 无存储区静默假成功；`permissions.contains` 缺少 `try/catch` 或降级弹窗未复用并发去重锁；`<dialog>` `close` 事件未监听、未在 `dispose()` 解绑或未防异步重入；`pagehide`/`close` 未 flush 合法草稿；`focus` 刷新清空草稿或测试报错文案；补写覆盖测试中/报错反馈；总开关关闭时误禁用第 4 块；面板新增非约定控件；`popup.css` 与 `SETTINGS_PANEL_CSS` 实质内容不一致；矮屏未夹紧高度、未用夹紧后高度居中或把副屏负坐标硬夹为 `0`；`handleMessage` 破坏前 3 参兼容性或异步 `onMessage` 分支未同步返回 `true`；`T3-1` 越界改动 `src/content/renderer.ts` 或提前实现 `T3-2`。
- `low`：错误中文提示不够明确（如 IPv6 未提示改用 `127.0.0.1`/`localhost` 或缺项未指明具体字段）；`body` 未显式设置 `overflow-y: auto` 导致矮屏滚动依赖默认行为；`Promise.race` 落败分支未吸收拒绝或未用流式 `TextDecoder`。
