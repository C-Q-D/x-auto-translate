---
id: chrome-offline-fallback-guard
name: Chrome 离线翻译兜底、锚点隔离与生命周期检查
enabled: true
when: 改动涉及 Chrome 内置离线翻译适配器、免费层双源编排、源语言识别、离线错误重试、缓存 provider 写入、页内居中设置卡片/离线语言包预下载或非 X 页独立小窗兜底时跑
trigger_paths: ["src/shared/errors.ts", "src/shared/cache.ts", "src/shared/offline-languages.ts", "src/shared/messages.ts", "src/background/index.ts", "src/content/extractor.ts", "src/content/format-guard.ts", "src/content/chrome-offline-adapter.ts", "src/content/free-tier-translator.ts", "src/content/renderer.ts", "src/content/settings-modal.ts", "src/content/index.ts", "src/popup/**"]
---

## 查什么
核查免费层 `X 原生 → Chrome 离线` 双源降级边界、源语言错标清洗、DOM 锚点隔离与换行/短链保真、`self.Translator` 手势下载与销毁生命周期、页内居中设置卡片/离线语言包预下载及非 X 页独立小窗兜底、免费层缓存 `provider` 写入与截断帖失效，以及双失败零大模型调用硬底线。

## 检查步骤
1. **降级边界与零大模型红线**：检查 `src/content/free-tier-translator.ts` 与 `src/content/index.ts`，确认针对普通推文/评论的 `translate()` 路径，仅在 X 原生返回非 `CANCELLED` 失败（如无入口、429 限流、网络/超时、响应异常）且 `signal.aborted === false` 时降级 Chrome 离线；`CANCELLED` 或已中止信号绝不触发离线翻译。免费层及双失败路径严禁自动调用 OpenAI 兼容模型或任何第三方外部接口，双失败后必须保留原正文不变并挂载失败提示与「重试」按钮。
2. **源语言识别与错标兜底**：检查 `src/content/extractor.ts` 与 `src/content/chrome-offline-adapter.ts`，确认 `FeedCandidate` 透传 `lang: string | null`；源语言解析基于去除 `<a href>` 锚点后的可分析正文，正确规范化/映射 BCP-47（如 `in→id`、`iw→he`），过滤 `zh`/`zh-*` 及 X 占位码（`und`/`zxx`/`qme`/`qht`/`qam`/`art`/`qst` 等）；使用强脚本占比（假名→`ja`、谚文→`ko`）覆盖明显错标的 `lang`，同时不因长外语文本夹带个别外来词误判整帖；`lang` 缺失或被过滤时按“可用 `LanguageDetector` → 轻量脚本启发式”兜底，不假设 `LanguageDetector` 必然可用。
3. **DOM 锚点隔离、换行保真与码点索引**：检查 `src/content/format-guard.ts` 与 `src/content/chrome-offline-adapter.ts`，确认：
   - 直接遍历 `textEl` DOM，将有效 `<a href>` 隔离为不可翻译边界，绝不把 URL/`@提及`/`#话题` 文本送进 `Translator.translate()`；忽略 `<a>` 内 `aria-hidden="true"` 隐藏片段，不放行未通过 `sanitizeHref` 的危险协议；
   - 仅将文本节点 `\n`（含 `\r\n` 归一化）与 `<br>` 视为换行，不把包裹 `@提及` 的行内 `<div>` 当段落分隔；纯文本按行送译并保留行首尾空白与纯空白/纯标点/空行结构；对非空待译段调用 `translate()` 返回空串或纯空白时报错，而非渲染空白正文；
   - 回填 `TranslatedPost.entities` 时严格使用 **Unicode 码点索引**（`Array.from(...).length`，非 UTF-16 `.length`）；优先直接复用经 `sanitizeHref` 校验的原 `<a href>`（保持原大小写），若需基于文本构造 `@`/`#` 链接则对编码做孤立代理项兜底防抛 `URIError`，最终交由 `buildProtectedTranslationBody` 渲染，使原链接保留在正文原位。
4. **`Translator` 生命周期、手势下载与防卡死**：检查 `src/content/chrome-offline-adapter.ts` 与 `src/content/index.ts`，确认：
   - `available` 可无手势直接创建并按语言对复用实例；`downloadable` 无瞬态用户手势（如 `!navigator.userActivation?.isActive`）返回 `CHROME_OFFLINE_NEEDS_DOWNLOAD`（附 `sourceLanguage`）；跨标签页未知 `downloading` 无手势返回 `CHROME_OFFLINE_DOWNLOADING`；
   - 用户点击「重试」且失败码为 `CHROME_OFFLINE_NEEDS_DOWNLOAD` 或 `CHROME_OFFLINE_DOWNLOADING` 时，在点击事件**同步窗口**内（任何 `await` 或队列等待之前）调用 `prewarm(sourceLanguage)` 触发 `Translator.create()` 并写入按语言对共享的 `creatingPromises` 池（防重复下载；清理池项须校验 promise 引用相等，避免旧任务误删新任务）；
   - 单帖取消/滚出屏幕仅放弃本帖等待，不中断共享 `creatingPromises` 内的语言包下载；单次 `translate()` 透传 `AbortSignal` 并带超时与 `Promise.race` 兜底保护（超时映射为 `CHROME_OFFLINE_ERROR` 而非 `CANCELLED`）；
   - 仅 `stop()`（关闭总开关）递增停止代数，立即安全 `destroy()` 已有 `Translator`（及已创建的 `LanguageDetector`）实例，并对延迟 resolve 的在途创建实例立即 `destroy()` 防内存泄漏，同时刷新受影响的在途下载快照（不让面板停在过期百分比）；普通 SPA 切页不销毁可复用实例、不中断在途语言包下载；关闭总开关后在设置面板内仍可重新触发语言包下载并在重开后复用。
5. **免费层缓存 `provider` 协同与日志脱敏**：检查 `src/content/index.ts` 与 `src/shared/cache.ts`，确认**免费层**成功结果按真实 `provider`（`'x-native' | 'chrome-offline'`）与 `tier: 'free'` 写入内存与 24h 持久化缓存（保持既有 `llm` 优先级不被覆盖，且 `chrome-offline` 截断帖在详情页全文态下自动失效重翻）；`console.warn` 仅记录 `{ tweetId, code, httpStatus?, sourceLanguage? }` 等安全脱敏字段，绝不输出原始异常消息、正文内容或 Cookie/Token。
6. **兼容与阶段门控**：确认 `deps.translate` 兼容既有单测契约、`TranslatedPost` 不破坏既有持久化缓存结构校验；**阶段门控项**：仅当本次审查意图锚点或工单未纳入对应能力时，不得在内容层提前引入「大模型重翻」按钮（留待 `T3-2` 放行）、折叠帖原地自动展开或 X Article 长文双按钮（留待 Wave 4 放行；设置面板范围边界、`manifest.json`、零 `innerHTML` 与零外部 `http(s)://` 资源由 `01-batch-quota-and-popup-boundary` 核查，OpenAI 兼容模型配置与动态主机权限由 `openai-config-and-permission-guard` 核查）。
7. **页内居中设置卡片、共享下载池与独立小窗兜底**：检查 `src/content/settings-modal.ts`、`src/popup/*`、`src/background/index.ts` 与 `src/shared/offline-languages.ts`，确认：
   - `x.com` 页内居中卡片与自动翻译共享同一个 `OfflinePackController` / `creatingPromises` 池；关闭卡片绝不中止在途下载，重开卡片实时同步进度；`computeDownloadPercent` 正确兼容归一化 `0..1` 与字节数 `total` 并钳制到 `0..100`（忽略 `NaN`/负数/`Infinity`）；
   - 关闭总开关 `stop()` 既不移除设置卡片宿主节点，也不注销 `TOGGLE_SETTINGS_PANEL` 运行时消息监听；
   - 居中卡片使用 Shadow DOM 样式隔离、原生 `<dialog closedby="any">` + `showModal()` + `!('closedBy' in HTMLDialogElement.prototype)` 外部点击兜底 + 可见关闭按钮；下拉菜单使用 `appearance: base-select` + `::picker(select)` 避免原生直角框；
   - `background` 的 `action.onClicked` 在非 X 页或通信失败时居中聚焦/新开 `popup/popup.html` 独立小窗且对并发点击去重；独立小窗在 `pagehide` 释放本地离线实例池。

## 不查什么（防误报）
- 单测中通过 `deps.translate` 注入自定义翻译函数时默认记录 `provider: 'x-native'` 属刻意兼容 Wave 1 / `T2-1` / `T2-2` 测试契约，不报错。
- 在未纳入 Wave 3 大模型重翻的改动中，`CHROME_OFFLINE_*` 错误态仅展示失败提示与「重试」按钮，不要求提前出现「大模型重翻」入口。
- `src/shared/cache.ts` 若已满足 `chrome-offline` 枚举与截断失效规则而无需修改逻辑，不按“遗漏修改 `cache.ts`”报错。
- 含非日语/韩语源语言的纯汉字片段按原样跳过送译属防误译保护，不按“漏翻”报错；日语/韩语源语言中的汉字片段仍须送译。
- X Article 长文通过 FreeTierTranslator.translateOfflineOnly 跳过 X 原生直连共享 offlineAdapter 属 T4-2 实测硬结论（X 原生不支持长文全文），连同 article:<id> 缓存由 06-x-article-translation-guard.md 独立核查，不按“未先尝试 X 原生”报错。

## 严重级别
- `high`：`CANCELLED` 仍触发离线降级；免费层或双失败自动调用大模型/第三方接口；将 `<a href>` 送进 `Translator.translate()` 导致 `t.co` 短链被改小写死链或丢失；使用 UTF-16 `.length` 导致含 Emoji 推文 `entities.indices` 错位；放行未校验危险 `href`；「重试」未在同步点击手势内预热导致 `NotAllowedError` 死循环；`stop()` 未销毁已有或延迟 resolve 的 `Translator` 实例造成内存泄漏；`stop()` 误卸载设置卡片或注销 `TOGGLE_SETTINGS_PANEL` 监听导致无法再打开面板；关闭页内卡片误中止在途语言包下载；独立小窗 `pagehide` 未释放本地离线实例池造成泄漏；免费层缓存仍写死 `'x-native'` 导致截断离线帖进详情页不失效；`console.warn` 泄漏敏感信息。
- `medium`：单帖取消中断共享 30MB 语言包下载；SPA 切页误销毁实例池；`creatingPromises` 清理未校验引用相等导致旧 promise 误删新 promise；单次 `translate()` 缺少超时或未透传 `AbortSignal`；将行内 `<div>` 误当换行或丢失空行/首尾空白；非空待译段 `translate()` 返回空串/纯空白未报错导致空白正文；源语言未排除 `<a href>` 锚点文本、未过滤 `zh`/`zh-*` 或 X 占位码，或强脚本覆盖缺少占比保护导致长外语夹单字误判；`x.com` 卡片与自动翻译未共享 `OfflinePackController`/`creatingPromises` 池或重开不同步进度；`computeDownloadPercent` 未处理归一化/字节数兼容或 `NaN`/越界；居中卡片缺少 Shadow DOM 隔离、`<dialog closedby="any">` 外部点击兜底或可见关闭按钮；`action.onClicked` 在非 X 页未做并发点击去重导致重复弹窗；在未纳入对应波次的改动中提前引入「大模型重翻」按钮、折叠帖原地自动展开或 X Article 长文双按钮。
- `low`：离线错误文案与约定语义不一致或缺少可读提示；下拉菜单未按约定使用 `appearance: base-select` + `::picker(select)` 定制样式；非 X 页独立小窗缺少“下载期间请保持此窗口打开”提示。
