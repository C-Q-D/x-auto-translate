---
id: manual-llm-retranslate-guard
name: 手动大模型重翻、占位保护与 24h llm 缓存检查
enabled: true
when: 改动涉及单条推文/评论手动「大模型重翻」、OpenAI 占位符编解码、后台 TRANSLATE_WITH_OPENAI / CANCEL_OPENAI_REQUEST 代理或 llm 缓存优先与截断保护时跑
trigger_paths: ["src/content/openai-codec.ts", "src/content/format-guard.ts", "src/content/chrome-offline-adapter.ts", "src/content/free-tier-translator.ts", "src/content/renderer.ts", "src/content/index.ts", "src/shared/cache.ts", "src/shared/messages.ts", "src/background/openai-client.ts", "src/background/index.ts"]
---

## 查什么
核查单条推文/评论手动「大模型重翻」的核心红线：自动刷推与免费层双失败零大模型调用、链接/换行/表情占位保护、后台代理与按标签页隔离取消、独立调度与虚拟列表重挂载防竞态、单条状态流转与双「重试」隔离，以及 24h `llm` 缓存优先与截断不盖全文。

## 检查步骤
1. **零自动调用与密钥隔离红线**：
   - 检查 `src/content/index.ts` 与 `src/content/free-tier-translator.ts`：日常自动刷推（`handleArticleVisible`、`scanArticles`、`wakeStandby`、`enqueueTranslation`）及免费层双失败分支绝不触发 `TRANSLATE_WITH_OPENAI`；仅用户点击 `data-xat-llm-retranslate` 或 `data-xat-llm-retry` 时发起；X Article 长文手动点击 `data-xat-article-llm` 或 `data-xat-article-llm-retry` 发起的分块翻译由规则 `06-x-article-translation-guard.md` 管辖，不在此报越界。
   - 检查 `src/shared/messages.ts` 与 `src/content/index.ts`：`TRANSLATE_WITH_OPENAI` 仅传 `{ type, requestId, tweetId, encodedText }`，内容脚本推文翻译链路不读取、不传输、不打印 `apiKey`；未配置与未授权统一以后台经 `readOpenAIModelsStore` 读取当前激活模型（保留 V1 `xat_openai_config` 读时迁移兼容）与 `permissions.contains` 为准，两者均零外部 `fetch`。
2. **占位符编解码与 P0 链接排版保护**：
   - 检查 `src/content/format-guard.ts` 与 `src/content/chrome-offline-adapter.ts`：共用的 `anchorToken` 与码点实体追加 helper（如 `createTranslatedPostBuilder`）按 **Unicode 码点**（`Array.from(piece).length`）累加 `entities.*.indices`，不改变 `extractSourceDomSegments` 的既有合并/归一语义。
   - 检查 `src/content/openai-codec.ts`：
     - 编码前扫描原文文本片段避让占位符前缀碰撞；每个 `<a href>` 每次出现均分配独立编号（同帖重复出现的相同链接或 `@提及` 必须拥有不同 ID）。
     - 解码时把 `\r\n?` 统一为 `\n`，按**同一占位符 ID** 去重（不误删同帖原本重复出现的相同链接/提及），重建 `urls` / `userMentions` / `hashtags`；空或纯空白译文拒收（如返回 `null`）并映射为 `OPENAI_INVALID_RESPONSE`；缺失或被改坏的占位符交由既有 `buildProtectedTranslationBody` 复活或兜底渲染到 `data-xat-preserved-links`。
3. **后台翻译代理与按标签页隔离取消**：
   - 检查 `src/background/openai-client.ts`（及 `src/content/index.ts`）：单条推文仅发 **1 次** `TRANSLATE_WITH_OPENAI` / `POST /chat/completions` 请求（X Article 长文分块批译由规则 `06-x-article-translation-guard.md` 管辖）；系统提示词明确把用户消息视为待翻译纯数据（防提示词注入）、忠实直译、仅输出简体中文译文、严禁扩写/补充背景/解释说明/润色发挥或删减信息，并原样保留 `[[XATLINK*]]` 与 `[[XATBLOCK*]]` 占位符及段落/换行/列表/表情；`translateWithOpenAI` 复用 `requestOpenAIChatCompletion`，默认超时 `45_000ms`（不改动探活默认 `15_000ms`），保持 `redirect: 'error'`、`credentials: 'omit'`、`cache: 'no-store'`、请求体在 `{ model, messages }` 外按单字段附带可选推理参数（`thinking: { type: 'disabled' }` 或 `reasoning_effort`，严禁同时发送两个字段）、不强传 `temperature`/`max_tokens`、仅读取 `choices[0].message.content`（忽略 `reasoning_content`）。
   - 检查 `src/background/index.ts`：按 `sender.tab?.id` 隔离在途 `requestId -> AbortController` 映射（防跨标签页误取消）；在 `readOpenAIModelsStore` / `permissions.contains` 之前登记 `AbortController` 并在 `await` 后检查 `signal.aborted`；翻译路径绝不调用 `permissions.request` 或弹独立小窗；在请求结束（校验引用相等后清理）、`CANCEL_OPENAI_REQUEST` 与 `tabs.onRemoved` 时中止并清理。
4. **独立调度、虚拟列表防竞态与取消生命周期**：
   - 检查 `src/content/index.ts`：手动重翻不进入免费层 `SerialTranslationQueue`、不扣减 `BatchScheduler` 配额；按 `tweetId` 维护 `pendingLlmTargets` 防同帖重复点击，发起时锁定捕获 `source` 指纹；`sendMessage` 返回后、挂载译文前先清理 `pendingLlmTargets`，防刚成功的译文被误挂回 `loading`。
   - 检查 `handleArticleVisible`、`scanArticles` 与 `commitLookup`：存在同 `sourceHash`（且同 `sourceTruncated`）的在途 `pendingLlmTargets` 时，将重挂载 `textEl` 并入目标集合；使用 `hasSettledRoot` 判定已定态根（不假设 `nextElementSibling === null`）；原为免费失败态时禁止重入免费层覆写为 `data-xat-state="loading"`，原为已译态挂载后同步恢复 `data-xat-llm-status="loading"`。
   - 检查生命周期与取消：同页且总开关开启时离屏完成仍使用发起期捕获的 `source` 指纹写入 24h 缓存；`stop()`、切页、`pagehide`（在途时监听、归零时对称移除，可与 X Article 在途大模型请求经统一同步 helper `syncPageHideListener` 共享懒绑定，仅在两侧均归零时对称移除）触发 `CANCEL_OPENAI_REQUEST` 并丢弃过期结果；切入 `/compose/post` 等叠层跳过页仅取消在途请求与清掉 `[data-xat-llm-status="loading"]`（不误删 `error`/`hint`），保留背景 `translated` / `failed` 根节点与「看原文」状态；跳过页点击重翻/重试为无操作；`sendMessage` 断连 reject 时清理加载态并展示脱敏错误与大模型「重试」。
5. **单条状态机、双「重试」隔离与向后兼容**：
   - 检查 `src/content/renderer.ts`：`mountTranslation` 与 `mountErrorState` 新增参数均可选；已译态（`data-xat-tier="free" | "llm"`）与免费失败态旁追加 `<button type="button" data-xat-llm-retranslate="true">大模型重翻</button>`；免费 `loading` 态不加按钮；控制栏（`data-xat-controls`）、LLM 状态子行（`data-xat-llm-status`）与失败态根节点不新增 `<a>` 或 `<img>`；原 `textEl` 不增挂新属性；不改 `[data-xat-status="failed"]` 精确文案。
   - 检查 `data-xat-llm-status` 独立子行：加载中（`loading`）保留点击前视图并禁用同帖「大模型重翻」与免费「重试」；未配置与未授权（`hint`）分别显示固定文案 `未配置模型，请点击扩展图标完成配置` 与 `尚未授权该模型域名，请打开扩展面板点「测试连接」完成授权`（后者不同于 `src/shared/errors.ts` 的面板探活默认文案）且保留当前视图与「大模型重翻」可用；失败（`error`）原地更新子行（不替换根节点，保留「看原文」态）并提供 `data-xat-llm-retry="true"`（点击重调 OpenAI）；免费失败态改点免费 `data-xat-retry` 时先清掉旧 LLM 子行再走免费层。
6. **24h `llm` 缓存优先、截断保护与阶段门控**：
   - 检查 `src/shared/cache.ts` 与 `src/content/index.ts`：大模型成功结果写入 `tier: 'llm'`、`provider: 'openai'`；`preservesFullTranslation` 在 `!existing.sourceTruncated && incoming.sourceTruncated && incoming.provider !== 'x-native'` 时返回 `true`（同时覆盖 `chrome-offline` 与 `openai`），且列表页本次 DOM 仍展示刚返回的大模型译文而不覆盖已有详情页全文缓存；编辑或过期后按免费层重翻。
   - 阶段门控：**仅当本次审查意图锚点或工单未纳入对应能力时**，不得改动 `src/popup/*`，不得提前引入未立项能力（设置面板 V2 双 Tab、主题与多模型边界由规则 `01` 与 `03` 核查）。

## 不查什么（防误报）
- `src/background/openai-client.ts` 中 `requestChatCompletion` 对 `OPENAI_CANCELLED` 记录脱敏 `warn` 属 `tests/t3-1.test.ts` 既有契约，不报错；也不要求改动 `src/shared/errors.ts` 中 `OPENAI_PERMISSION_DENIED` 的面板探活默认文案。
- 不要求对模型大幅改坏的占位符（如全角括号、改拼写）做模糊正则还原；已有 `buildProtectedTranslationBody` 的纯文本恢复与 `data-xat-preserved-links` 兜底条负责保底链接可见可点。
- 不要求跨 Service Worker 重启持久化在途请求表；SW 重启后底层 `fetch` 已终止，内容脚本捕获断连并允许手动重试即可。
- `T3-2` 在 `data-xat-tier="llm"` 已译态继续保留「大模型重翻」按钮，属已确认行为，不报冗余。
- `pagehide` 仅在存在在途大模型请求时动态绑定、归零时移除，属刻意避免影响既有 `stop()` 监听序列且零闲置开销，不报“未在 `start()` 常驻绑定”。
- 列表页未展开折叠帖点「大模型重翻」时，页面展示本次截断译文而缓存保留详情页已有全文（`skipped_full_priority`），属刻意保护全文缓存，不报“页面与缓存不一致”。
- 不挑剔仅在极端非真实浏览场景才出现的理论边缘情况。
- X Article 长文手动双入口、多块 OpenAI 编解码（含 XATBLOCK 标记与严格拒收残留/未知/跨块/前导零占位符）、分块调度与 article:<id> 缓存由 06-x-article-translation-guard.md 独立核查，不在本规则重复报错。

## 严重级别
- `high`：自动刷推或免费层双失败自动调用大模型；手动重翻扣减 `BatchScheduler` 配额；`TRANSLATE_WITH_OPENAI` 携带/暴露 `apiKey` 或日志/UI 泄露明文密钥、原始异常消息或原始响应体；未配置/未授权仍发起外部 `fetch` 或在翻译路径调用 `permissions.request`；占位符按 URL 文本而非占位符 ID 去重导致误删同帖重复链接，或使用 UTF-16 `.length` 导致 `entities.indices` 错位；空/纯空白译文覆写原正文；大模型失败清空原正文/免费译文或破坏「看原文」状态；`data-xat-llm-retry` 误调免费层；关开关/切页后过期译文覆盖已还原原文；`llm` 缓存被免费层覆盖，或列表截断态 `openai` 覆盖详情页已有全文缓存。
- `medium`：手动重翻进入免费层串行队列；缺少占位符前缀碰撞避让；后台取消未按 `sender.tab?.id` 隔离、未监听 `tabs.onRemoved` 或 `await` 前未登记 `AbortController`；内容脚本缺少 `pagehide` 取消或 `sendMessage` 断连残留加载态；虚拟列表重挂载（`handleArticleVisible`/`scanArticles`/`commitLookup`）误让在途免费失败帖重入免费层、丢掉「大模型翻译中…」或成功挂载后误残留 `loading`；同页离屏完成未用发起期 `source` 指纹写缓存；切入 `/compose/post` 误删背景 `translated`/`failed` 根节点或非 `loading` 的 `error`/`hint` 子行；跳过页点击重翻/重试未拦截；翻译超时仍沿用 `15s`（未设 `45s`）；`mountTranslation`/`mountErrorState` 破坏旧参数兼容、改坏 `[data-xat-status="failed"]` 文案、在免费 `loading` 态加按钮或在原 `textEl` 增挂新属性；改点免费「重试」未清理旧 LLM 失败子行；在未纳入对应能力的改动中越界改动 `src/popup/*` 或提前实现 Wave 4 能力。
- `low`：未配置/未授权提示文案与约定不一致；译文加载中未对同帖重翻/免费重试按钮做视觉置灰；内容脚本侧（`src/content/index.ts`）对 `OPENAI_CANCELLED` 仍打印失败 `warn` 日志。
