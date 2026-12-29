# 成员使用

> 本文是 [TeamAI CLI 使用指南](../../usage-guide.zh-CN.md) 的一部分。

## 成员接入

```bash
npm install -g teamai-cli
cd /path/to/my-workspace
teamai init https://github.com/your-org/your-repo
```

整台机器：

```bash
teamai init https://github.com/your-org/your-repo --scope user
```

不配平台 token，用已有的 SSH Key 或 Git 凭据：

```bash
teamai init https://gitlab.example.com/yourgroup/yourrepo --provider git
```

只影响本机。`push` 会推送分支，PR/MR 需要自己到 Git 平台上创建。

只读、不使用 git：

```bash
teamai init --http https://your-team-host/api --token <api-key>
```

Agent 接入凭证（`sk-`）只能给一个 Agent 用。用 `--agent <tool>` 指明是哪个 Agent，每个 Agent 各存各的。某个 Agent 现有的凭证还能用时，再给它新凭证不会启用，已下发的模型继续可用。

需要明确替换仍有效的旧凭证时，在 `init --http` 或 `source add-http` 上使用 `--replace-token --token <new-key>`。`sk-` 仍归属单个 Agent，照旧用 `--agent <tool>` 指明即可；TeamAI 不检查旧凭证是否有效，直接使用新值，同一端点下其他 Agent 的凭证和工作区绑定保持不变。共享 `hk-` 凭证无需该参数即会替换，因此它只对 `sk-` 生效。`--force` 仍只负责允许覆盖已有初始化配置，不负责选择凭证：

```bash
teamai init --http https://your-team-host/api --agent workbuddy --token <new-key> --force --replace-token
```

新凭证绑定后，后端可能立即使旧凭证失效。此参数只替换连接凭证，不直接修改现有模型文件里的 key；模型仍需成功执行配置同步。

然后把要同步的工作区纳入管理：在每个工作区里跑一次 `teamai bind-project`。绑定 ClawPro 项目是可选的，不绑定就加 `--skip`（以后不再提示）。同一个仓库的 worktree 会继承主检出的选择。没跑过这条命令的工作区，HTTP Agent 不会上报也不会同步，每个会话会提示一次；已纳管但还没绑定项目的工作区，每个新会话（以及隔了一段时间后）都会再提示，直到绑定或选择不绑定；在脚本等非交互环境里跑 `teamai bind-project` 会直接列出账号下的项目，供脚本执行者展示给用户。

在 Linux 上接入 Knot A2A 设备时，用 `teamai init --http <endpoint> --agent knot --token <agent-access-token>` 纳管。在 Bot 获准使用的工作区运行 `teamai bind-project --agent knot` 查看可用项目，再用 `teamai bind-project --agent knot --project-id <id>` 绑定当前目录（可用 `--unbind` 解绑并撤权）。

用同一个地址和 key 再运行一次，会保留它们。换到另一个地址或 key 需要 `--force`，不加时什么都不会改：

```text
$ teamai init --http https://new-host.example/api --token <new-key>
...
✖ The HTTP local agent already uses https://your-team-host/api. Re-run with --force to replace it with https://new-host.example/api.
$ teamai init --http https://new-host.example/api --token <new-key> --force
```

```bash
teamai doctor
teamai list
```

## 日常使用

### 自动同步

会话启动时会在后台同步。Git 团队会在 60 秒内复用成功刷新的仓库。并发启动会等待同一安装范围的同步锁，再从已刷新的克隆检查本地下发。新的 checkout 和工具目标仍会收到资源。拉取或子模块更新失败不算作刷新，60 秒过后的第一次启动会重试。执行 `teamai pull` 可立即刷新；工具没有会话启动 hook 时，也请手动执行。

你改过的 skill、rule、agent，pull 会留下。

```bash
teamai pull
teamai pull --dry-run
```

### 团队包

```bash
teamai packages
```

团队的 `packages` 有变化时，会话启动会提示你跑这条。不会自动安装。

### 排除个人不需要的 Skill

```bash
teamai skill exclude add using-superpowers
teamai pull

teamai skill exclude remove using-superpowers
teamai pull
```

只影响本机。

同一份列表也按名字排除团队的 MCP server——适用于已经自己在跑同名 server 的成员：

```bash
teamai skill exclude add tracker
teamai pull
```

`pull` 之后就不再投放这个 server，`teamai doctor` 也不再报它。

这份列表按**名字**排，不分类型：排除 `tracker` 会同时排掉团队里叫 `tracker` 的 skill 和 MCP server。

### 推送本地资源

```bash
teamai push
teamai push --role pm
```

新的 skill、rule、agent 会问放到哪个目录，选项来自你的角色和当前项目。已经开着的 pull request 会更新原来那一个。

push 会筛查待投递的内容（#2023）。文件内容命中精确密钥形态（厂商 token 前缀、PEM 块、JWT、Bearer 头）时拒绝推送；宽松的 `key=value` 对或本机环境变量的值只警告并照常推送。报告点名文件、行号和命中的模式，且无论放行与否都会打印；`--allow-secrets` 用于明知有密钥仍要推送。

### 查看状态

```bash
teamai status
```

### 角色管理

```bash
teamai roles list
teamai roles set hai   # 团队统一分配角色时除外（见下）
teamai pull
```

角色怎么定义，见[分发管理机制](./distribution.md#角色和项目)。如果团队在 `manifest/members.yaml` 里分配角色，你的角色由该文件决定：`roles list` 显示它们，`roles set` 会被拒绝，改动要通过该文件——见[在团队仓库里分配角色](./distribution.md#在团队仓库里分配角色)。

### 标签订阅

```bash
teamai tags list
teamai tags subscribe frontend testing
teamai tags unsubscribe testing
teamai pull
```

## 提交 Co-Author 署名

团队仓库的 `teamai.yaml`：

```yaml
sharing:
  coAuthor:
    enabled: false
```

`false` 去掉提交尾注，`true` 保留。不写这一项，teamai 不改各工具自己的设置。

本机 `~/.teamai/config.yaml` 的 `coAuthorEnabled` 优先。下一次 `teamai pull` 写入各工具的配置。

## 自动压缩阈值

团队仓库的 `teamai.yaml`：

```yaml
sharing:
  autoCompact:
    tokens: 400000
```

之后上下文达到约 400K tokens 时，各 AI 工具会在下一次压缩检查时压缩对话；长的一轮在检查前可能略超过这个数。各工具按自己的方式换算：

| 工具 | 写入的设置 |
|------|-----------|
| Claude Code、TClaude | `settings.json` 的 `autoCompactWindow` = tokens + 33K |
| CodeBuddy、WorkBuddy | `settings.json` 的 `autoCompactWindow` = tokens ÷ 工具的运行中压缩比例（0.92，WorkBuddy 为 0.9） |
| Codex、TCodex | `config.toml` 的 `model_auto_compact_token_limit` = tokens |
| DeepSeek Harness | `cordis.patch.yml` 中 `compaction-basic` 一行，每个模型一个比例 |

模型自身窗口更小时，工具仍按模型窗口压缩，所以小窗口模型不受影响。工具无法接受这个数时，teamai 跳过它并说明原因：有环境变量覆盖了该设置、CodeBuddy 自定义模型没有 `maxInputTokens`、或 DeepSeek Harness 没有合适的模型。Cursor 没有这类设置。pull 之后重启工具生效。

这些文件是整台机器共用的，所以只由一个 scope 决定：有 user scope 时用它，否则用 pull 所在的 workspace。你自己设的值不会被覆盖。该 scope 配置里的 `autoCompactTokens` 优先，`0` 表示不参与。团队删掉这一项后，下一次 `teamai pull` 移除 teamai 写入的值。

## 让分发的文件不进入 git

```yaml
sharing:
  gitExclude:
    enabled: true
```

`teamai pull` 把下发的路径写进本机 `.git/info/exclude`，不改 `.gitignore`。这些文件工具照常加载，`git status` 看不到。

在 self 模式的团队中，下列工具提交的 hook 配置只保留 teamai 的内置 hook，新克隆的仓库照样有。团队自己的 hook 写进旁边那个工具视为你个人的文件：

| 工具 | 提交的文件 | 团队 hook |
|---|---|---|
| Claude Code | `.claude/settings.json` | `.claude/settings.local.json` |
| CodeBuddy | `.codebuddy/settings.json` | `.codebuddy/settings.local.json` |
| Qoder | `.qoder/settings.json` | `.qoder/settings.local.json` |

本机项目配置里的 `gitExcludeEnabled` 优先。下一次 pull 生效。
