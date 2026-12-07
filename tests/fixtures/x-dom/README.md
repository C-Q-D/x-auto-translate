# `tests/fixtures/x-dom/` 真实 `x.com` 脱敏 DOM 样本索引

> 来源：`T1-1`（2026-12-03）与 `T4-2`（2026-12-07）真实 `x.com` 探针采集，已脱敏个人账号名、数字 ID 与隐私信息，完整保留 `x.com` 真实标签层级、`data-testid`、`data-block`、`role`、`lang`、`dir`、`a` 链接拆段结构与嵌套关系。

| 样本文件 | 对应真实场景 | 用于验证的规则 |
| :--- | :--- | :--- |
| `foreign-plain-and-links.html` | 英文多段推文 + `t.co` 短链（含 `<span aria-hidden="true">` 拆段与省略号） | 主正文提取、`\n\n` 换行保留、链接 `<a>` 与 `href` 100% 零丢失 |
| `foreign-mention-and-quote.html` | 英文主正文（含 `@提及` 嵌套容器）+ 引用推文框（`[role="link"][tabindex="0"]` 内含第二个 `tweetText`） | 仅提取最外层主正文、严格跳过内层引用推文 |
| `foreign-with-link-card.html` | 英文主正文 + `[data-testid="card.wrapper"]` 外链预览卡片 | 仅提取最外层主正文、严格跳过外链预览卡片 |
| `folded-show-more-button.html` | 英文折叠帖 + `button[data-testid="tweet-text-show-more-link"][type="button"]` | 识别原地展开型折叠按钮（区别于带 `href` 的跳转链接） |
| `skip-chinese-and-emoji.html` | 简体中文帖、中英混排中文为主帖、`lang="en"` 误标中文帖（含 `<img>` 与 Unicode 表情） | 跳过中文为主正文（不盲信 `lang` 属性）、兼容两种表情形态 |
| `skip-x-article-and-dm-shell.html` | X Article 容器排除特征、发推输入框、左侧导航、`/i/chat` 私信壳子（无私信正文） | Wave 1 排除 X Article 防误翻、跳过全部非正文区域 |
| `native-translate-response.sample.json` | `POST https://api.x.com/2/grok/translation.json` 脱敏响应结构 | 按 `result.text` 与 `result.entities` 渲染链接与换行 |
| `x-article-reader-full.html` | 真实英文 X Article 全文阅读页（`twitterArticleReadView`、封面图、大标题、顶部互动栏、Draft.js 正文/列表/外链/嵌套图注） | Wave 4 X Article 块级提取、跳过外层 `<section>` 仅译图注、双按钮挂载位与 `articleId` 提取 |
| `x-article-feed-card.html` | 真实英文 X Article 信息流预览卡片（`article[data-testid="tweet"]` 内含 `article-cover-image`、标题与 4 行摘要，无 `tweetText`） | 区分信息流预览卡片与全文阅读页，确认信息流卡片不误触发自动翻译 |

## 尚未实时采到的细分子类（`UNVERIFIED`）
- X Article 全文阅读器中的 `h1`、`h3`、`blockquote`、`pre`/`code`、正文内 Twemoji `<img>` 与斜体行内标签（本次 2 篇真实样本未出现）；
- 点击会跳转详情页的折叠帖入口 `<a data-testid="tweet-text-show-more-link">`（`T1-1` 与 `T4-2` 均未实时刷到）；
- 繁体中文、纯数字/符号、纯媒体无文字的独立实时样本。
