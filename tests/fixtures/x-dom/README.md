# `tests/fixtures/x-dom/` 真实 `x.com` 脱敏 DOM 样本索引

> 来源：`T1-1` 真实 `x.com` 探针采集（2026-12-03），已脱敏个人账号名与隐私信息，完整保留 `x.com` 真实标签层级、`data-testid`、`role`、`lang`、`dir`、`a` 链接拆段结构与嵌套关系。

| 样本文件 | 对应真实场景 | 用于验证的规则 |
| :--- | :--- | :--- |
| `foreign-plain-and-links.html` | 英文多段推文 + `t.co` 短链（含 `<span aria-hidden="true">` 拆段与省略号） | 主正文提取、`\n\n` 换行保留、链接 `<a>` 与 `href` 100% 零丢失 |
| `foreign-mention-and-quote.html` | 英文主正文（含 `@提及` 嵌套容器）+ 引用推文框（`[role="link"][tabindex="0"]` 内含第二个 `tweetText`） | 仅提取最外层主正文、严格跳过内层引用推文 |
| `foreign-with-link-card.html` | 英文主正文 + `[data-testid="card.wrapper"]` 外链预览卡片 | 仅提取最外层主正文、严格跳过外链预览卡片 |
| `folded-show-more-button.html` | 英文折叠帖 + `button[data-testid="tweet-text-show-more-link"][type="button"]` | 识别原地展开型折叠按钮（区别于带 `href` 的跳转链接） |
| `skip-chinese-and-emoji.html` | 简体中文帖、中英混排中文为主帖、`lang="en"` 误标中文帖（含 `<img>` 与 Unicode 表情） | 跳过中文为主正文（不盲信 `lang` 属性）、兼容两种表情形态 |
| `skip-x-article-and-dm-shell.html` | X Article 容器排除特征、发推输入框、左侧导航、`/i/chat` 私信壳子（无私信正文） | Wave 1 排除 X Article 防误翻、跳过全部非正文区域 |
| `native-translate-response.sample.json` | `POST https://api.x.com/2/grok/translation.json` 脱敏响应结构 | 按 `result.text` 与 `result.entities` 渲染链接与换行 |

## 尚未实时采到的细分子类（`UNVERIFIED`）
- X Article 全文阅读器内部详细块级 DOM（Wave 1 已有排除特征，Wave 4 前补采即可）；
- 点击会跳转详情页的折叠帖入口（本次仅实测到原地展开型 `<button>`）；
- 繁体中文、纯数字/符号、纯媒体无文字的独立实时样本。
