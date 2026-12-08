<div align="center">
  <img src="icons/icon-128.png" width="84" height="84" alt="X Auto Translate" />
  <h1>X Auto Translate</h1>
  <p><b>像刷中文社区一样刷 X（Twitter）——零配置免费无感翻译，按需手动大模型精读</b></p>

  <p>
    <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-3462ad?style=flat-square&logo=googlechrome&logoColor=white" alt="Chrome MV3" />
    <img src="https://img.shields.io/badge/TypeScript-5.8-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Tests-515%20passing-16a34a?style=flat-square" alt="515 Tests Passing" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="#效果预览">效果预览</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#快速安装">快速安装</a> ·
    <a href="#配置大模型可选">大模型配置</a> ·
    <a href="#权限与隐私">权限与隐私</a>
  </p>
</div>

---

刷 X 时反复点「翻译帖子」很打断节奏，批量硬刷容易触发限流，普通翻译插件还经常把原帖链接吞掉或把段落揉成一团。

**X Auto Translate** 是一款专注桌面端 Chrome 的无感中文阅读助手：平时刷推**零配置、纯免费自动翻译**，保护每一个链接与换行；遇到值得精读的推文或 X Article 长文，再由你一键手动调用自己的 OpenAI 兼容大模型。

## 效果预览

### 真实推文无感替换
外语主正文原位替换为简体中文，原帖链接、`@提及` 与段落换行完整保留，外链卡片保持原样，下方附带 **「看原文」** 与 **「大模型重翻」** 入口：

<div align="center">
  <img src="docs/images/x-feed-demo.png" width="540" alt="X 推文自动翻译效果" />
</div>

### V2 双标签设置面板（浅色 / 柔和深色）
在 `x.com` 页内点击扩展图标弹出居中悬浮卡片（非 X 页自动回退居中独立小窗），支持 **`自动 / 浅色 / 柔和深色`** 三态主题实时同步：

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/settings-general-light.png" alt="常规设置面板（浅色）" />
      <br />
      <sub><b>常规页（浅色水彩纸感）</b>：总开关、每批条数、离线语言包与主题</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/settings-models-dark.png" alt="多模型管理面板（柔和深色）" />
      <br />
      <sub><b>模型页（柔和深色夜景）</b>：多模型切换、推理档位与快捷测试</sub>
    </td>
  </tr>
</table>

## 核心特性

| 特性 | 说明 |
| :--- | :--- |
| 🆓 **零配置免费开箱** | 安装即用，默认优先走 **X 原生翻译**；无入口、限流或出错时无缝降级至 **Chrome 内置离线翻译（`Translator` API）**。 |
| 🛡️ **刷推零偷跑费用** | 自动翻译**绝不**调用大模型（即使免费层全失败也不自动升级）；OpenAI 兼容模型仅响应你的手动点击。 |
| 🔗 **链接与排版保护** | 外链网址、短链、`@提及`、`#话题`、Twemoji 表情与段落换行严格保护，单条随时一键 **「看原文 / 看译文」**。 |
| ⚡ **分批防限流 & 24h 缓存** | 默认每批最多翻译 20 条，滚至批次末尾自动续翻；译文存本机 24 小时回看秒出，原帖编辑自动失效。 |
| 📄 **折叠帖 & 长文全覆盖** | 可原地展开的折叠帖自动展开翻全文（跳离型入口禁点防跳转）；**X Article 长文**不自动打扰，提供「免费翻译 / 大模型翻译」双手动入口。 |
| 🧠 **V2 多模型与推理控制** | 最多保存 20 套 OpenAI 兼容模型，支持 `GET /models` 拉取与非文本过滤、纯中文 6 档「思考 / 推理控制」及「测试连接」。 |

## 翻译流程一览

```mermaid
flowchart LR
  A["刷推自动进入批次"] --> B{"命中 24h 本机缓存?"}
  B -- "是" --> F["原位写回译文 + 保护链接与排版"]
  B -- "否" --> C["X 原生翻译 (免费首选)"]
  C -- "成功" --> F
  C -- "无入口 / 限流 / 失败" --> D["Chrome 内置离线翻译 (免费兜底)"]
  D -- "成功" --> F
  D -- "不可用" --> E["保留原文 + 重试 / 大模型重翻"]

  M["手动点击「大模型重翻 / 长文大模型翻译」"] --> L["自配 OpenAI 兼容模型 (按需动态授权)"]
  L --> F
```

## 快速安装

> **环境要求**：桌面端 Chrome（离线翻译兜底需浏览器支持内置 `Translator` API）、Node.js（推荐 Node 24+）与 `npm`。

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/C-Q-D/x-auto-translate.git
cd x-auto-translate
npm install

# 2. 构建扩展产物到 dist/
npm run build
```

3. 打开 Chrome，地址栏输入 `chrome://extensions/` → 开启右上角 **「开发者模式」** → 点击 **「加载已解压的扩展程序」** → 选择项目下的 **`dist/`** 目录即可使用。

## 配置大模型（可选）

不配置也能正常免费自动翻译；需要精读长文或复杂推文时，再按以下 3 步配置：

1. 点击浏览器右上角扩展图标，切到 **「模型」** 标签页，点击 **「+ 添加新模型」**；
2. 填入任意 OpenAI 兼容接口（内置 DeepSeek / OpenAI 官方地址快捷填入）与 API Key，点击 **「获取模型」** 自动拉取并筛选对话模型（也支持手动输入）；
3. 按需选择 **「思考 / 推理控制」** 档位（如对长文选择「关闭思考」提速），点击 **「测试连接」** 通过后保存并启用。

## 权限与隐私

| 权限 | 用途说明 |
| :--- | :--- |
| `storage` / `alarms` | 在本机浏览器保存设置、多模型配置与 24 小时译文缓存，并定时清理过期记录。 |
| `x.com` / `twitter.com` / `api.x.com` | 仅在 X 页面提取/写回正文以及调用 X 原生翻译接口。 |
| `optional_host_permissions`（可选） | **默认不启用**；仅当你测试、拉取或手动调用自定义大模型接口时，针对所填域名按需动态申请。 |

所有开关、API Key 与译文缓存**仅保存在你的本机浏览器中**，API Key 只会发往你自己填写并授权的接口地址，不经过任何第三方中转服务器。

## 设计克制（明确不做）

为了保持页面干净、零打扰，当前版本刻意不做以下能力：

- 不做“原文 + 译文”双语对照展示；
- 不翻译引用推文框与外链预览卡片（只翻最外层主正文）；
- 不自动翻译 X Article 长文，不在刷推时自动消耗大模型额度；
- 不接入三者之外的其他付费/公开翻译源，不做云同步与独立设置页。

## 本地开发

```bash
npm run typecheck   # TypeScript 静态类型检查
npm run build       # 使用 esbuild 打包扩展至 dist/
npm test            # 运行全部 515 项单元测试（node --test tests/*.test.ts）
```

<details>
<summary>点击展开项目目录结构</summary>

```text
.
├── manifest.json          # Chrome MV3 扩展清单
├── icons/                 # 扩展图标（16 / 32 / 48 / 128 px 透明圆角 PNG）
├── scripts/
│   └── build.mjs          # esbuild 构建与静态资源拷贝脚本
├── src/
│   ├── background/        # Service Worker：缓存清理、动态权限与 OpenAI 代理
│   ├── content/           # 内容脚本：提取、分批调度、排版保护、长文与页内设置卡片
│   ├── popup/             # 独立小窗与 V2 双标签设置面板 UI / 样式
│   └── shared/            # 共享存储、24h 缓存、消息契约、多模型配置与错误定义
├── tests/                 # 基于真实脱敏 x.com DOM 样本的单元测试套件
└── docs/
    ├── PRD.md             # 完整产品需求文档与验收标准
    └── images/            # README 演示截图
```

</details>

完整需求边界与验收标准见 [docs/PRD.md](docs/PRD.md)。

## License

本项目基于 [MIT License](LICENSE) 开源 © 2026 C-Q-D。
