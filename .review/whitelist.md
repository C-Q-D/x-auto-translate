# Code Review Whitelist

- `src/content/extractor.ts` | pattern: `折叠帖` | reason: T1-2a 暂不编写临时逻辑跳过折叠帖；X 原生接口已支持直接返回折叠帖全文，残留“显示更多”按钮与自动展开留待后续折叠帖工单统一收口。
- `src/content/index.ts` | pattern: `个人主页` | reason: 下一张工单 T1-2b 即正式支持个人主页、详情页、评论区及 SPA 切页取消，T1-2a 不新增随后即删的临时视图屏蔽代码，进入 T1-2b 时移除本条豁免。
