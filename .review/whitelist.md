# Code Review Whitelist

- `src/content/extractor.ts` | pattern: `折叠帖` | reason: T1-2a 暂不编写临时逻辑跳过折叠帖；X 原生接口已支持直接返回折叠帖全文，残留“显示更多”按钮与自动展开留待后续折叠帖工单统一收口。
