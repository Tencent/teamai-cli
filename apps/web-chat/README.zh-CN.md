# TeamAI Web Chat（团队 AI 对话应用）

一个小型网页应用，供全体小组成员共同开发：可以调用各家大模型，在界面上配置 API KEY，并且 KEY 既不会暴露给浏览器，也不会提交进仓库。

本应用位于 `apps/web-chat/`，独立成包——有自己的 `package.json`、依赖和工具链，不影响 `teamai-cli` 包本身。

## 技术选型

| 部分 | 选择 | 理由 |
| --- | --- | --- |
| 前端 | React 19 + Vite + TypeScript | 仓库本身就是 TypeScript；Vite 开发热更新快、一条命令构建。 |
| API 服务 | Node 20+ 上的 Express | 后端代理让 API KEY 只留在服务端（纯前端方案会把 KEY 暴露在浏览器里，还会被各供应商的 CORS 拦住）。 |
| KEY 存储 | `apps/web-chat/data/config.json` | 由 `.gitignore` 排除，写入权限 `0600`，返回浏览器时只给掩码串。 |
| 流式输出 | 全链路 SSE | 供应商的流式响应被转发成统一的 `data:` 事件，界面边生成边渲染。 |
| 协议 | OpenAI 兼容 + Anthropic | 覆盖 OpenAI、DeepSeek、智谱 GLM、月之暗面 Kimi 及任何 OpenAI 兼容端点，另有 Anthropic 原生协议。 |

## 快速开始

```bash
cd apps/web-chat
npm install
npm run dev
```

打开 http://localhost:5173。Vite 提供界面，并把 `/api` 代理到 8787 端口的 API 服务。

### 配置供应商

1. 点击 **Settings**（尚未保存 KEY 时会自动弹出）。
2. 选择 **Provider**——会自动填入 baseUrl 和协议；其他供应商选 *Custom (OpenAI-compatible)* 并填地址。
3. 输入或选择 **Model**（自由填写，下拉里是所选供应商的常见模型建议）。
4. 粘贴 **API key** 并 **Save**，再点 **Test connection** 验证 KEY、地址和模型都可用。

保存时会做基本校验（KEY 非空且不少于 8 个字符、不含空格；baseUrl 必须是合法的 http(s) 地址；模型名非空）。之后再次保存时 KEY 留空即沿用已保存的 KEY。

### 对话

输入消息回车发送，回复流式逐步显示。对话支持多轮——每次请求都会带上完整历史。**Stop** 中断正在生成的回复，**New chat** 重新开始。失败会在对话里给出明确原因（KEY 无效、余额或额度不足、模型不存在、地址不可达等）。

## 生产构建

```bash
npm run build   # 把界面构建到 dist/
npm start       # 在 http://127.0.0.1:8787 同时提供 dist/ 和 /api
```

`PORT`、`HOST` 环境变量可覆盖默认值（`8787`、`127.0.0.1`）。服务默认只监听本机回环地址；如果要让组员从局域网访问，需自行设置 `HOST=0.0.0.0`——注意此时能连到该端口的人都可以用这份 KEY。

## 目录结构

```
apps/web-chat/
├── server/          # Express API：配置存取、供应商预设、大模型代理
│   ├── index.ts     # 路由：/api/providers、/api/config、/api/config/test、/api/chat
│   ├── config.ts    # 校验并持久化设置（KEY 只留在服务端）
│   ├── llm.ts       # 上游请求、SSE 解析、错误映射
│   └── providers.ts # 供应商预设（OpenAI、Anthropic、DeepSeek、智谱、Kimi、自定义）
├── src/             # React 界面（聊天、设置对话框、流式客户端）
└── data/            # 运行时创建，已被 git 忽略，存放 config.json（权限 0600）
```

## 参与开发

按仓库现有工作流：从 `main` 拉分支开发，提交后开 PR。适合当前架构的后续方向：

- 助手回复的 Markdown 渲染
- 从供应商 `/v1/models` 动态拉取模型列表
- 会话持久化（服务端会话或本地导出）
- 设置里增加系统提示词 / 采样参数

## 安全说明

- API KEY 只存放在 `apps/web-chat/data/config.json`，`.gitignore` 保证它不进仓库；文件写入权限为 `0600`。
- `GET /api/config` 永远不返回完整 KEY——只有掩码预览（如 `tes****3456`）。
- 所有对大模型的调用都经后端代理，KEY 不会出现在浏览器请求、日志或仓库中。
