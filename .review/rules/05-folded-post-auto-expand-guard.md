---
id: folded-post-auto-expand-guard
name: 折叠帖原地自动展开安全护栏与非阻塞兜底检查
enabled: true
when: 改动涉及折叠帖识别、原地自动展开点击、展开超时兜底或折叠帖缓存衔接时跑
trigger_paths: ["src/content/extractor.ts", "src/content/index.ts", ".review/whitelist.md"]
---

## 查什么
核查折叠帖（`US-7`）原地自动展开的“绝不误跳页面”硬护栏、批次统一计数与待命帖不提前展开、展开过程非阻塞与失败兜底、缓存命中展开衔接，以及生命周期取消与观察器/定时器零泄漏。

## 检查步骤
1. **原地展开白名单护栏（绝不误跳页面）**：检查 `src/content/extractor.ts` 的 `findInPlaceExpandButton`，确认严格排除引用推文（`[role="link"][tabindex="0"]`）与外链卡片（`[data-testid="card.wrapper"]`）内部按钮，且仅放行同时满足 `<button>`、`type="button"`、无 `href`/`data-href`/`formaction`、`role` 缺失或为 `button`（拒绝 `role="link"`）、不嵌套于 `a[href]`/`[role="link"]`、不含后代 `a[href]`/`[role="link"]`、未禁用且未隐藏（含 `aria-disabled`/`aria-hidden` 小写归一）的元素；对 `<a href>` 等跳离型入口及无明确 `type="button"` 按钮返回 `null`（0 次点击），同时 `isTruncatedFoldedArticle` 仍返回 `true`。
2. **批次统一计数与待命帖不提前展开**：检查 `src/content/index.ts`，确认仅外语折叠帖（跳过中文/纯链接/X Article）在 `BatchScheduler.registerMiss` 返回 `admit` 后才触发展开；`standby` 待命折叠帖绝不提前点击展开；虚拟列表重挂载同 `tweetId` 不二次扣减批次名额；`syncQueueCapacity()` 将在途 `admit` 展开数计入队列容量。
3. **非阻塞异步等待、失败兜底与代次重检**：确认展开等待在 `SerialTranslationQueue` 之外执行（不阻塞同批后续帖翻译）；`button.click()` 包裹 `try/catch` 并在点击后立即经由 `isCurrentRun()`（内含 `routeObserver?.checkNow()`）校验代次，不通过则立刻退出且不新建观察器/定时器；批循环（`scanArticles`/`commitLookup`/`refillStandby`）首行补代次重检防同步切页后连续误点；超时（默认 `2500ms`，`expandTimeoutMs` 经 `Number.isFinite` 规范化）或抛错记录 `failedExpandTweetIds`（同一 DOM `article` 同时由 `WeakMap<Element, string>` 形式的 `attemptedExpandArticles` 防重）防止死循环，并立即回退翻译当前可见正文；展开后兼容 `textEl` 原地变更与 React 节点替换，变中文为主或回收时按 `article` 级清孤立 `loading` 根并跳过；展开为全文后同步复查 `readMemoryCache` 再入队（不引入多余异步 `persistentCache.get` 竞态）。
4. **缓存命中展开与单槽兼容**：确认命中 24h 缓存的折叠帖立即挂载译文（0 翻译请求、0 扣批次名额）；后台 best-effort 展开超时/失败时记入 `failedExpandTweetIds` 并保持已挂载译文不变；展开后若 `textEl` 原地变化且仍处于译文显示态（`display === 'none'`），重跑 `mountCacheEntry` 补全折叠尾部新 `<a href>` 保护并优先采用最新 `readMemoryCache`（防跨页 `llm` 降级）；若 React 替换 `textEl` 须按 `article` 级清理旧译文根再重挂（防中英双正文）；回收为新 `tweetId` 或变中文为主时恢复被隐藏 `textEl` 的 `display`；若展开后与缓存不兼容（旧截断非 `x-native` 缓存，或已有全文缓存 `!entry.sourceTruncated` 的隐藏尾部被编辑）则触发重新翻译；不破坏既有 `preservesFullTranslation` 与 `llm` 缓存优先不变量。
5. **竞态守卫与生命周期零泄漏**：确认 `handleArticleVisible`、`scanArticles`、`prepareStandbyLookup` 按精确 `textEl` 保护 `admit` 展开中的 `loading` 不被误当克隆残影清除；`attachIntersectionObserver` 仅跳过同一存活 `article` 的在途 `admit` 展开，旧 `article` 断连后允许重挂载新 `article` 立即接管；拆旧根、`admitOrPark`/`enqueueTranslation` 入口以及校验通过后的 `retranslateWithLlm`/`retryTweet` 均取消同帖旧 `cache-hit` 观察器；`stop()` 与 `handleRouteChange()`（含 `/compose/post` 叠层）取消全部 `pendingExpands`（断开 `MutationObserver` + `clearTimeout`，仅清 `admit` loading，不删背景已译根）并清空 `failedExpandTweetIds`；`stop()` 重置 `attemptedExpandArticles`（`handleRouteChange()` 不重置以防叠层返回重点击）。
6. **阶段收口与门控**：确认 `.review/whitelist.md` 已移除 `折叠帖` 阶段性豁免；仅当本次审查意图锚点或工单未纳入 X Article 长文手动翻译时，不得提前引入 X Article 双按钮。

## 不查什么（防误报）
- X 原生翻译返回的外链卡片末尾 `t.co` 链接保留渲染属 P0 链接保护红线，不按“多余链接”报错。
- `tests/t2-3.test.ts` 两处历史未展开用例显式传入 `expandTimeoutMs: 0` 属适配 Wave 4 自动展开超时兜底的同步单测配置，不视为放宽断言。
- `tests/t3-2.test.ts:70-74` 的 `markFolded` 刻意不设 `type="button"` 以测试未展开截断态，不按“漏展开”报错。
- 已准入折叠帖在展开后变为中文为主或并发命中内存缓存时保留已占批次名额（不改 `BatchScheduler` 增加回滚逻辑），属简单设计取舍，不报错。
- 不挑剔仅在极端非真实场景下出现的理论边缘问题。

## 严重级别
- `high`：点击 `<a href>` / `role="link"` / 嵌套于链接或含后代链接的跳离型入口，或引用推文/卡片内按钮；`standby` 折叠帖提前点击展开或重复扣减批次名额；展开超时/抛错导致死循环点击或永久卡死同批后续帖；点击后缺 `isCurrentRun()` 校验或批循环缺代次重检导致观察器/定时器泄漏或切页连点；`stop()`/切页未取消观察器/定时器或过期回调覆盖已还原原文；`textEl` 被替换后残留孤立 `loading`/译文根造成中英双正文，或回收未恢复隐藏 `textEl` 导致空白推文；旧 `article` 断连后新 `article` 被 IO 永久跳过漏翻。
- `medium`：`button.click()` 未 `try/catch`；展开中 `loading` 被 `handleArticleVisible` 误当克隆残影清除；`syncQueueCapacity` 未计入在途 `admit` 展开数导致队首误淘汰；展开为全文后未同步复查 `readMemoryCache` 或引入多余异步读盘竞态；展开后变中文为主仍送译；缓存命中展开未补尾部 `<a href>` 保护、误降级跨页 `llm` 缓存、超时误删已挂载译文或未写 `failedExpandTweetIds`；拆旧根/入队/有效手动重翻未取消旧 `cache-hit` 观察器；未清理 `.review/whitelist.md` 的 `折叠帖` 豁免；在未纳入 X Article 的改动中提前引入长文双按钮。
- `low`：定时器在 Node 环境未 `.unref()` 导致单测收尾延迟；`expandTimeoutMs` 未做 `Number.isFinite` 规范化；失败日志包含多余非脱敏信息。
