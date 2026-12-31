# Dashboard

> 本文是 [TeamAI CLI 使用指南](../../usage-guide.zh-CN.md) 的一部分。

---

```bash
teamai dashboard
teamai dashboard --port 8080
```

浏览器打开 `http://localhost:3721`。侧栏是总览，下面分三组：执行（会话、Token 与费用、工作流运行、评分器、基准测试、分发）、上下文（知识库、资源）、改进（改进中心、自我改进）。会话和趋势是这台机器上的；知识库和改进中心读团队仓库；Token 与费用可以看本机或团队。

## 改进中心

改进中心读成员用 `teamai push` 发布到 `teamai-reports` 的统计，所以数据只新到最近一次有成员推送的时候。可选 7、30、90 天：

- **团队用量**：结束会话、成功率、纠偏率、已知费用（附日均）、对话轮数、缓存读取占比，并与上一个同样长度的时段对比。上一个时段会话太少时不显示变化。
- **每日图表**：会话（分有无纠偏）、已知费用（附日均）、对话轮数、活跃成员。鼠标停在柱子上看当天数字，也可以展开成表格。
- **改进建议**：本页数字指向的事项，每条附要运行的命令。
- **团队技能采纳**：近 30 天用了哪些团队技能、哪些没人用，以及多人还在用、但已不在团队仓库的技能。次数是累计值，因为统计只记每个技能的总次数和最后使用时间，不记每天的次数；列表先按人数、再按最近使用排序。
- **摩擦信号**：团队的纠正、中断和拒绝工具调用次数，以及占会话的比例。
- **知识维护**：归档、需更新、可晋升的候选，各附对应命令。页面本身不执行任何操作。

一个技能在一轮对话里只计一次。Claude Code、Codex、Cursor、CodeBuddy 和 Muse 的每个 hook 都带轮次 id。其他工具由输入提示的 hook 开启新一轮，在 macOS 和 Linux 上这一步在后台做，agent 这时已经拿到了提示。如果这一轮的第一个工具调用就用了某个技能，它可能记到上一轮里；上一轮已经记过这个技能时，这次不再计数。

## 会话共享（Session sharing）

总览页的**会话共享**面板针对当前工作区，说明在每种[运行模式](workflow.md#有人值守与无人值守的运行)下会话是否发布到 `teamai-reports`、是否评分，以及原因：

- 每种模式的发布和评分策略，以及它来自哪项设置，如 `the default` 或 `teamai.yaml sessions.publish.unattended`。有人值守的 `ask` 显示“摩擦提醒提供 teamai-share-learnings 时提议”（见 [teamai-share-learnings](workflow.md#teamai-share-learnings-和-teamai-share-session)）；无人值守的 `ask` 显示“等同于 off：无人在场确认”。
- 本机在每种模式下捕获的会话：活跃、等待 drain、保留在本机、等待归档、已归档。文件已不存在的会话不计入。另有已结束运行中等待归档的步骤会话。
- 正在等待的内容，以及要运行的 drain。drain 只结束并发布与其运行模式相同的会话，因此在有人值守的机器上，面板会为无人值守会话给出 `TEAMAI_MODE=unattended teamai score --drain`，在 Windows 上则是 `$env:TEAMAI_MODE='unattended'; teamai score --drain`。
- 归档位置、`daily_limit` 及其来自哪项设置、评判会话的评分器、teamai 不读取其会话的已启用工具，以及 `teamai doctor` 报告的设置问题。

**本机**是启动 `teamai dashboard` 的 shell 的运行模式。面板只显示计数和设置名，从不显示会话内容，也不修改任何设置。相关设置见[会话](sharing.md#会话)和[已结束的会话](scorers.md#已结束的会话)。

## 成员设置（Member settings）

总览页的**成员设置**面板针对当前工作区，像 `teamai doctor` 一样列出每个由某一层级设置的[成员设置](reference.md#成员设置)：生效值、设置它的层级和文件，以及更低层级的值。

| 设置项 | 生效值 | 来自 | 其他层级 |
|---|---|---|---|
| `ai.tool` | `claude` | 此工作区，`~/.teamai/projects/<slug>/config.yaml` | 本机 `codex` |
| `workflows.tools.default` | `codex` | 本机，`~/.teamai/config.yaml` | — |
| `recallEnabled` | `false` | 此工作区，`~/.teamai/projects/<slug>/config.yaml` | 本机 `true`，团队 `false` |
| `updatePolicy` | `skip` | 用户配置，`~/.teamai/config.yaml` | 此工作区 `auto`，未使用 |
| `workflows.retention` | `7d` | 本机，`~/.teamai/config.yaml` | 团队 `30d`，此工作区 `2 weeks`，未使用 |

由 user scope 决定 `updatePolicy` 或 `autoCompactTokens` 时，此工作区自己的值标为“未使用”；teamai 跳过的值也是，例如不是时长的 `workflows.retention`。面板不列出 `scoring`，因为本机的 `scoring` 只会让评判更严格：每种模式和每日上限来自哪项设置，见会话共享面板。**未读取**列出没有 user scope 安装的 `~/.teamai/config.yaml` 中不是成员设置的键，如 `excludedSkills`。在侧边栏选择另一个工作区即可对比。面板不修改任何设置：请编辑它给出的文件。

## 工作流运行（Workflow Runs）

工作流运行页为当前工作区列出三部分。**本机运行**是这台机器上的运行文件，实时读取：状态、已租用的步骤、等待回答的 HITL 请求，以及已结束运行的记录是否已送达团队。**团队上报历史**是 `teamai-reports` 分支上所有成员的运行记录。每行显示工作流（有别名时显示别名，名称在下方）、驱动、状态、命名结局、时长、token、所运行的定义以及产出：交付的拉取请求和分享的经验，例如一次 `teamai-share-learnings` 运行贡献的两条经验。定义对团队工作流显示 `团队 <修订>`（没有已推送提交包含它时显示“无团队修订”），对 `teamai-share-session` 这样的[默认工作流](workflow.md#默认工作流)显示 `teamai 默认 <版本>`，两种情况下面都显示源哈希。

**交接的运行**是有人[发布](workflow.md#在另一台机器上继续运行)的运行中的运行，每个都附带接手它的命令：

| 行 | 所需条件 | 下一步 |
|---|---|---|
| `release` · 待接手 · alice | 现在需要人工：only a person can answer the approval at ship | 由人运行 `teamai workflow resume <run> --claim` |
| `review` · 待接手 · chen | 可能需要人工的步骤：`pair`、`review.fix`；运行器会接手，若到达这些步骤，会再次发布待接手 | `teamai workflow resume --next`，或由人现在运行 `teamai workflow resume <run> --claim` 接管 |
| `ship-issue` · 待接手 · alice | 无：运行器可以完成 | 在该仓库的检出中运行 `teamai workflow resume --next` |
| `release-docs` · 待接手 · alice | 运行器需要：环境变量 `SIGNING_KEY`、运行 notes 的工具。本机缺少：sign requires env SIGNING_KEY, which has no value here → set SIGNING_KEY in the environment, or declare it in the team repo with teamai env add SIGNING_KEY --secret and give it a value with teamai env set SIGNING_KEY | 在该仓库的检出中运行 `teamai workflow resume --next` |
| `nightly-report` · 持有中 · bob | — | `teamai workflow resume <run> --claim` 从 bob 接管 |

在交出运行的那个安装上，下一步改为 `teamai workflow resume <run>`，在那里把它收回。待接手的本机运行会在状态下方注明。被其他安装接手的本机运行，按 `teamai-reports` 最近一次显示的样子，在状态的位置显示那个安装（`持有者 bob`），或运行在那里的结束方式（`已成功 · 结束者 bob`），它也不再计入本机运行中或等待中的数量：其详情把它在本机留下的未结束步骤显示为`在另一个安装上`。**运行器需要**（需要人工的运行上为**其机器需要**）列出剩余步骤的 `requires.env` 键和提示词步骤：照[其作业](workflow.md#从-ci-接手交出的运行)那样在运行器上配好。**本机缺少**是本机缺的那部分，与 `teamai workflow resume` 列为 `cannot run here` 的一致。状态栏统计待接手的运行和需要人工的运行。页面本身不认领任何运行：命令在接手运行的机器上启动驱动。

页面显示运行记录会发布的内容，以及每个步骤的实时状态和等待中 HITL 请求的选项。输入、`for_each` 条目、输出、提示词、HITL 消息和本地路径都留在运行文件里。HITL 问题请在运行的驱动提问处阅读。运行详情显示每个 pass 的产出：它分支上的 commit、为它交付的拉取请求，以及 `teamai contribute` 在它的 attempt 中记录的经验。每个 pass 标出它的 Harness，例如 `claude · claude-sonnet-5-5 · review 步骤角色 · 3bb7751`。Harness 与同一步骤上一个 pass 不同的 pass 会写明改了什么，例如 `review` 第 2 个 pass 下的 `模型已变: claude-sonnet-5-5 → claude-opus-5-5`。本机运行中被跳过的步骤会在状态下方显示原因，例如 `Step "label" was skipped: its if is false: steps.check.outcome == 'failed'` 或 `Step "ship" was skipped: it needs "test", which failed.`。每个 pass 的评分显示标签、分数和判定来源：`评审模型`、`评分器检查`、`合并请求 CI`、`受保护路径` 或 `人工标注`，例如 `delivered: partial · 分数 0.5  合并请求 CI`。运行的评审次数统计每个评审模型标签（批量评审的 Token 只算一次）和每次失败的评审及其消耗的 Token，不计入由阶段判定的标签。已结算的本机运行的**分支**显示它的[分支](workflow.md#运行留下的分支)去向：成功的运行列出保留的分支及原因（`拉取请求`、`最终副本`）、已删除的分支，以及删不掉、由 `teamai doctor --fix` 再次尝试的分支。失败或取消的运行列出保留以供检查的分支，以及按 `workflows.retention` 从何时起 `doctor --fix` 会移除它们，并给出设置它的文件。已结束的[基准测试](benchmarks.md)运行的详情显示它的结果、用量和任务 × arm 表格，与 CLI 打印的一致。本地运行的详情还会在[步骤运行时](workflow-advanced.md#驱动定义和步骤运行时)上运行过的步骤下面，显示运行时和它展示的位置信息（例如打开它的链接），运行时什么都不展示时则显示它给这个位置的句柄；显示持有某个步骤正在等待的 Codex 登录的尝试；显示驱动的每个运行时暂缓了哪些步骤、为什么；并在等待中的 HITL 请求旁边显示在终端里回答它的 `teamai workflow respond` 命令。

在本机运行中，本机负责评审的 pass 还会列出每个没有标签的评分器及原因：

```text
review-quality: good · 分数 1  评审模型
test-coverage: bad · 分数 0  人工标注
style: 已失败 · judge_answer_invalid
  评审答案不符合评分器的答案 schema，因此没有写入标签。检查评分器的标签定义，然后重新评审。
  teamai score --run raa1e5b63a680fc90 --step review --pass 1 --scorer style
docs: 评审中，所在运行 r8fd8dc67cfd476f5 开始于 2026/11/3 13:04:43
naming: 未被抽样，抽样率 0%
评分运行: rd9b944dbf01dff5a 已成功 · r8fd8dc67cfd476f5 运行中
```

| 状态 | 含义 | 怎么办 |
|---|---|---|
| 尚未评审 | 评分器抽中了这个 pass，但还没有 `teamai-score` 运行接手。 | 等运行结束。`start: workflow` 的步骤要等它的工作流运行 `teamai score subjects` 时才评审。 |
| 未被抽样，抽样率 20% | 评分器的 `samplingRate` 没有抽中这个 pass。 | 无需处理，或用显示的命令照样评审。 |
| 评审中，所在运行 `<run>` | 这个 `teamai-score` 运行持有该评分器，且尚未结束。 | 打开该运行，看它在等哪个步骤。 |
| 等待 CI | 合并请求的 CI 尚未完成。等待不算中断。 | 无需处理：CI 完成后，下一次 `teamai-finished-sessions` 会评审它。 |
| 已中断 3/4 · 到期 `<time>` | 评分运行结束时没有给出标签，已发生这么多次。在评审开始前就结束的运行不计入，自第一次运行启动它起 14 天内都是如此。 | 无需处理：下一次 `teamai-finished-sessions` 会重新评审，直到第四次中断或到期。也可以用显示的命令立即评审。 |
| 已失败 · `<code>` | 这次评审以该错误码结束，自动评审不会再处理它。下方的说明给出原因。 | 修复说明中的原因，然后运行显示的命令。 |
| 已过期 | 运行最后一次变更后 14 天内未被评审。 | 用显示的命令评审。 |

该命令以 `named` 需求启动 `teamai-score`，会重新打开已失败或已过期的评分器。请在你自己的终端运行。pass 的每个评分运行都能打开自己的详情，尽管本机运行列表不显示 `teamai-score` 这类 `private` 运行。

本机运行下方的**本机评审情况**说明评审是否跟得上：

```text
本周标签 3 · 33% 通过   本周评审 Token 1,992   评审中 1 · 1 尚未评审
等待 CI 1               已中断 1 · 0 已过期     已失败 1 · judge_answer_invalid 1
判定来源  评审模型 1  合并请求 CI 1  人工标注 1
每日会话评审次数  daily_limit 10   0  3  0  6  0  10  2
缺少的标签
运行           轮次       评分器     原因
ship           change #1  delivered  等待 CI
review-change  review #1  style      已失败 · judge_answer_invalid   teamai score --run raa1e5b63a680fc90 --step review --pass 1 --scorer style
```

- 标签和评审 Token 统计本机最近 7 天写下的所有标签，包括基准测试的标签。失败的评审没有写入标签，因此它的 Token 不计入。
- 各状态统计本机运行列表中各 pass 的评分器。**缺少的标签**最多列出其中 25 个，最新的运行在前，不含未被抽样的评分器。
- **每日会话评审次数**按本地日期统计本机的会话评审次数，并与 `daily_limit` 对比。达到上限的日期显示为琥珀色。有人点名要求评审的会话也计数，但永远不会被拒绝。

等待中的 approve 或 choose 请求可以在运行详情里回答。回答和 CLI 走同一个 `respond` 操作，渠道为 `dashboard`，`agent: false`，因此可以回答必需审批。在 agent 会话中启动的仪表盘记录为 `agent: true`，与从该 shell 回答相同，不能回答必需审批。回答带上页面显示的 pass：如果该请求期间已被回答或替换，页面会显示拒绝原因并刷新。其他网站无法提交回答。不带 `Origin` 请求头的请求（如普通 `curl`）也会被拒绝。这只表明回答来自浏览器，并不能阻止自行设置该请求头的本地脚本。

## 评分器（Scorers）

评分器页面显示每个有标签的[评分器](scorers.md)的通过率，数据来自 `teamai-reports` 上的 `scores/<member>/<YYYY-MM>.jsonl` 和本机的标签存储。它回答两个问题：评分器的通过率是否在变化，以及它是否因工具、模型、团队修订或定义而不同。

**一次只看一个度量。** 一个度量固定了评分器、评分标准版本（`rubric.sourceHash`，有 `teamRevision` 时一并显示）、来源（`workflow` 或 `session`）、运行模式，以及评审（人工标注，或评审的工具和记录的模型）。其中任何一项不同的标签都不会合并统计。例外是在任何评审者运行之前由某个阶段判定的标签（例如 CI 失败）。它不记录评审者，因此计入该评分器在该评分标准下每个模型评审的度量；在没有评审者为该评分标准打过标签时，它单独成为一个度量，即“由阶段判定”。评分器有模型评审时默认打开模型评审的度量，即使成员人工标注的会话更多也是如此；并默认打开标签带有 `teamRevision` 的最新评分标准，因此未提交的草稿不会成为默认视图。其他度量列在数字上方。没有运行模式的标签计入“未记录”。

**页面显示：**

- 7、30、90 或 180 天时间窗口内的通过率，以及标签数、通过数和未通过数。时间窗口按标签的评分时间计算，而不是工作发生的时间。之后重新评分的标签只计一次，计在重新评分的时间。
- 每周趋势。没有标签的一周显示为空缺，而不是 0%。
- **按值统计的标签**：此度量中保存每个值的标签有多少，以及该值对应的分数，分数高的在前。这些计数加起来等于标签数，因此有两个以上取值的评分器不会丢掉区分各种未通过的信息，也可以从中读出精确率或召回率。值按标签保存的原样显示。
- 通过与否以每个标签保存的结果为准。修改评分器的 `passingScore` 不会改变过去的结果。
- **分组依据**：工具、模型、团队修订、智能体定义、团队资源交付时针对的角色、项目或标签、指纹、工作使用的团队技能，或判定工作流标签的阶段。列出两个技能的标签会同时计入两组。模型分组会把工具报告的模型和仅请求的模型分开。没有记录该项的标签记为“未记录”。标签按它[记录的 `agent`](scorers.md#标签评判的-harness) 分组。轮次以步骤自己的角色运行时，角色为该步骤角色，否则为成员角色。在标签记录 `agent` 之前写入的工作流标签，按它评审的那一轮的智能体分组，从运行记录中读取。在记录智能体之前的运行只提供定义。
- **按团队提交拆分。** 给出团队仓库的一个提交。标签的团队修订包含该提交时算作“之后”，由本机团队克隆中的 `git merge-base --is-ancestor` 检查。没有团队修订、或修订不在本机克隆中的标签记为“未记录”。拆分也作用于每个分组，因此可以比较加载某个技能的会话在修改该技能的提交前后的表现。
- **未通过的标签**，最新优先：作者、评分时间、它评判的 Harness（工具、模型、effort、角色和团队修订短哈希，或`未记录 Harness`）、平台、使用的技能、**回归**（指向这个失败的回归任务，或能否从它开始一个任务）和**经验**（指向这个会话的 learnings）；工作流度量还显示判定每个标签的阶段。页面每次列出 25 条，最多 1,000 条，点击 **显示更多** 列出后面的标签。选择一个分组即可只列出它的未通过标签。已推送到团队归档的会话显示 `teamai session resume <name> --platform <platform>`。工作流标签可以打开它的运行。
- **按 Harness 汇总的失败**，选中一个分组时显示：按 Harness 统计它的未通过标签，最多的在前，用来判断失败是否来自同一个 Harness。按工具分组并选中 `claude` 时，两个未通过标签显示为 `1 个未通过 claude · claude-sonnet-5-5 · spec 步骤角色 · 3bb7751` 和 `1 个未通过 claude · claude-sonnet-5-5 · frontend 成员角色 · 3bb7751`。点击团队修订短哈希即可按该提交拆分。
- **首次失败于**，选中一个分组且它的标签明显由通过转为失败时显示：`首次失败于团队修订 bbbbbbb · 最后通过于 aaaaaaa`。只有按评分时间排序后，该分组的标签先全部通过、之后全部失败，且失败标签的团队修订都没有出现在通过标签中时才显示。点击该修订即可在那里拆分。
- 按角色分组时，有基准测试 arm 以该角色运行的角色会链接到这些 arm：`review 步骤 · 基准测试 arm: review-sql · review ↗` 会打开基准测试页面上 `review-sql` 的 Arm 视图，并标出 `review`。列出的 arm 来自基准测试页面当前的时间窗口。
- **这些标签由什么判定**（标签记录了判定阶段的工作流度量）。[交付的合并请求](scorers.md#为交付的工作评分)由第一个未通过的阶段判定，评审模型只读取每个阶段都通过的工作：

  ```text
  这些标签由什么判定
  评审前已判定     38%   15 / 40 个标签 · 未调用评审模型
  评审模型通过率   72%   25 个标签交给了评审模型

  判定来源       标签数  通过  未通过  占比
  评审模型       25      18    7       63%
  合并请求 CI    9       0     9       23%
  评分器检查     4       0     4       10%
  受保护路径     2       0     2       5%
  ```

  此例中有 9 个合并请求在评审前就没通过 CI。问题出在工作本身或产生它的提示词，而不在评分标准。选择一行即可按该阶段分组并列出它的未通过标签。在 teamai 记录判定阶段之前评分的标签记为“未记录”。
- **摩擦提醒**（会话度量）：摩擦提醒触发过和未触发的会话，其中有多少有此度量的标签，以及其中多少通过。它只统计此时间窗口内（最多最近 30 天）在本机开始的你自己的会话，因为提醒状态只保存在本机。项目工作区统计它自己的会话。用户范围工作区统计本机上在所有项目工作区之外开始的会话。通过率只计算已标注的会话。本机没有提醒状态的会话记为“未记录”。会话的状态文件在最后一次写入一天后被删除时，teamai 会把它的提醒是否触发保留 30 天。

**评审者与人工标注的一致性**（会话度量）。[人工标注](scorers.md#手动标注会话)是成员自己对会话的判断。这个面板说明评审者的通过率是否可信：

```text
评审者与人工标注的一致性   13 个人工标注的会话
评审者                           标签数  已配对  一致  一致率  评审通过，人工未通过  评审未通过，人工通过
claude-code / claude-sonnet-4-5  23      8       6     75%     1                     1
codex / gpt-5.1-codex            12      3       1     33%     2                     0
人工标注                         13

不一致之处
人工标注         标注人  评审结论   评审者                           评分时间    打开
missed-bug 未通过  bob     good 通过  claude-code / claude-sonnet-4-5  10/27/2026  未推送到团队归档
partial 未通过     alice   good 通过  codex / gpt-5.1-codex            10/26/2026  teamai session resume claude-code_add-a-timeout-to-the-webhook-client_20261026 --platform claude-code
```

这里 Codex 评审者让两个团队判为未通过的会话通过了，因此它的通过率偏高。打开这些会话，然后改进评分标准的提示词或标签描述。

- 时间窗口内该评分标准的每个评审标签，与其会话最新的人工标注配对，无论由谁、何时标注。只有评分标准仍列有该值时，人工标注才会配对：以 `teamai pull` 缓存的评分器为准，或以本机团队克隆中该评分标准的标签所带团队修订处的评分器文件或目录为准。因此修改提示词后，新评分标准的评审标签会与已有的人工标注配对。
- 一致性按通过与否计算。**评审通过，人工未通过**表示评审者比成员宽松，**评审未通过，人工通过**表示它更严格。
- **不一致之处**列出每一处不一致，最新的在前。
- 评分器表格的**与人工标注一致**列显示每个评分器默认度量的同一结果。

基准测试运行的标签不计入。页面只读取标签和记录的配置，从不读取或显示评审的推理、提示词、对话记录、diff 或会话自身的 id。

来自会话和工作流运行的标签反映的是工具在实际遇到的工作上的表现。要在相同任务上比较工具、模型或团队资源，请运行基准测试。

## 自我改进（Self-improvement）

自我改进页面跟踪 [`teamai self-improvement run`](self-improvement.md)：从评分器的未通过标签，到修复它们的修改、修改在回归套件上的证明，再到合并后的通过率。它读团队仓库的克隆、`teamai-reports` 和 origin 上的 `teamai/self-improvement/*` 分支，不运行任何东西。

```text
Runs in CI · Last run 11/2/2026 07:29 · succeeded

10 Failing labels › 3 Regression tasks › 1 Proposed › 2 Proven › 2 Landed › 2 Better after

Landed 2                 Pull requests merged 2 / 3 · 67%     Failures with a regression task 3 / 10   Ready to run 1 / 2
Pass rate after them     1 closed without merging · 1 open    4 can become a task                      scorers with enough failures
+14 pts on average

Changes  All 4 | Proposed 1 | Landed 2 | Closed 1
CHANGE                                             SCORER          RESOURCES                        PROOF ON THE REGRESSION SUITE   PASS RATE BEFORE → AFTER   WHEN                       OPEN
Proposed  [teamai] Add skills/code-review/SKILL.md review-quality  prompts/review skills/code-review claude 3/5 → 5/5 +40 pts        Measured once it lands     11/2/2026 · Opened         Pull request
          and 3 more files · 2 regression tasks                                                     codex  2/5 → 4/5 +40 pts
Landed    Reviewer agent: read tests before the code   review-quality  agents/reviewer                  claude 2/3 → 3/3 +33 pts        53% → 62% +8 pts           10/24/2026                 a16e6e2
          (#44) · 1 regression task                                    rules/review-checklist
Closed    Review skill: ask for tests first            review-quality  —                                —                               Never landed               10/16/2026 · Closed        Pull request
                                                                                                                                                                without merging
Landed    Review skill: check every early return       review-quality  skills/code-review               Not run yet                     44% → 63% +19 pts          10/12/2026                 415b103
          (#41) · 2 regression tasks
```

| 部分 | 来源 |
| --- | --- |
| 已提议（Proposed） | origin 上默认分支还没包含的 `teamai/self-improvement/<scorer>` 分支。托管平台有回应时，**Open** 链接到它的 pull request，否则显示分支名。**When** 是 pull request 打开的时间，或分支最后一次提交的时间。 |
| 已合并（Landed） | 最近 180 天默认分支上的一个提交，它新增的回归任务来源于一个未通过的标签。 |
| 已关闭（Closed） | 来自 `teamai/self-improvement/<scorer>` 分支、被托管平台未合并就关闭的 pull request：团队拒绝的修改。 |
| 已合并的 PR（Pull requests merged） | 所有评分器分支上已结束的请求中，托管平台合并了多少。本机能登录 GitHub、GitLab、TGit 和 GitCode 时它们会回答。其他托管平台或没有回应的平台改为显示**打开的提议（Open proposals）**。 |
| 资源（Resources） | 修改新增或改动的文件，按顶层目录和名字显示。回归任务只计数，不列出。 |
| 证明（Proof） | `pulled` 臂运行了这个修改及其回归任务的最新一次基准测试：每个工具先在 `main` 上、再在修改上的通过率。以 squash 或 rebase 方式合并的 PR 保留托管平台所合并 head 的那次运行，GitHub 和 GitLab 会给出这个 head。点下面的日期打开这次运行。 |
| 前 → 后通过率 | 评分器的默认度量在修改的提交处拆分，和评分器页面的**按团队提交拆分**一样，统计 180 天。 |

**参与循环的评分器**显示最近 30 天有标签的每个评分器，现在运行一次会从哪些失败开始：

```text
SCORER          PASS RATE, 30 DAYS  FAILURES                                      NEXT RUN                                                                      CHANGES
review-quality  61% · 23 labels     3 can become a task · 3 covered               teamai self-improvement run review-quality --tools default=claude --sandbox  1 open · 2 merged · 1 closed
                                    Not usable: 1 uncommitted changes ·
                                    1 start not recorded · 1 commit not in this checkout
test-quality    80% · 5 labels      1 can become a task · 0 covered               Waiting for a second failure a task can start from                            0 open · 0 merged · 0 closed
```

对 `digest --json --scorer` 输出的内容，工作流 `improve` 步骤的 `if` 成立时，评分器就可以运行：默认是两个能开始任务的失败，或者 origin 上已有提案时再有一个。**设置**检查其余部分：生效的工作流（默认的，或团队的 `workflows/teamai-self-improvement.yaml`）、`.github/workflows/` 或 `.gitlab-ci.yml` 里运行 `teamai self-improvement run` 的定时任务和运行 `teamai benchmark run` 的 pull request 任务，以及回归套件和它的任务。**最近运行**列出这个工作流最近十次运行。点击评分器会在评分器页面打开它。

## 基准测试（Benchmarks）

基准测试页面显示所选工作区每一次已结束的[基准测试](benchmarks.md)运行：本机上的运行，以及 `teamai-reports` 上的运行记录，时间窗口为 30、90 或 365 天。在 **套件** 中选择一个套件。下面每个问题都指出回答它的面板，以及该面板在一个团队里显示的内容：这个团队每周运行 `fix-auth`，并用三个 Claude 模型运行 `migrate-db`：

| 问题 | 面板 | 显示的内容 |
|---|---|---|
| 团队的 auth 修复要不要改用 claude？ | **领先的 arm** | `claude 67% · 95% 57%–75% · 未能区分于 codex`。codex 是 56%（47%–65%）。两个区间重叠，所以这 7 次运行区分不了两者。改用之前先增加重复次数或任务。 |
| 我们 10 月 7 日合入的 auth 技能有用吗？ | **每次运行的通过率** | 一条点线 `团队资源已改动 · 62432de` 标出第一次带这个技能的运行。比较每个 arm 在线两侧的点。**运行** 表把这次运行的团队修订标为 `已改动`。 |
| `migrate-db` 上哪个模型值得花钱？ | **通过率与成本**，选 **成本** | sonnet 以每个 trial 0.31 USD 通过 73%，opus 以 0.89 USD 通过 78%，两者区间重叠。虚线连接通过率和成本都无人胜过的 arm：haiku、sonnet、opus。 |
| `migrate-db` 上 sonnet 省下的钱值得吗？ | **各 arm 的通过率**，sonnet 下方 | `每个通过 trial 的成本 0.4247 USD · 对照 opus (第一个 arm): 互不占优, 通过率更低, 63% 每个通过 trial 更便宜 · −5 pp · 95% −16 pp 至 +6 pp · 无法区分`。两个 arm 都没有在通过率和成本上同时胜出，这些运行也区分不了它们的通过率。每个通过 trial 的成本更低、通过率至少一样高的 arm 标为 `占优`。**最近一次运行** 用同样的方式解读最新一次运行。 |
| 更便宜的正确性评审可信吗？ | **评审校准** | `claude claude-haiku-4-5 10 3 30% 11% 至 60%`：在 10 个检查失败的 trial 中，它把 3 个标为通过。它的区间高于 0，所以这个面板移到 arm 上方。`claude claude-opus-5-5 high` 的 10 个一个也没放过（0% 至 28%）。没有评审做过校准时，面板会直接说明，并给出要加到 `suite.yaml` 的设置：`calibration: { rate: 10 }`。 |
| 每次运行用的是它固定的评审吗？ | **评审** | 每个评分器一行：运行固定的评审、检查判定了多少标签、每个评审给了多少标签，另一个评审给出的标签在 **偏差** 下计为 `1`。`评审模型 claude 同时也是以下 arm 的工具： claude` 提醒某个 arm 的工具在评审它自己的工作。 |
| 哪个任务需要修，是代码还是套件？ | **任务 × arm** | `refresh-race` 的 **不稳定的运行** 是 7/7：每次运行中都有 arm 对它既通过又失败，所以单个 trial 说明不了什么。`session-fixation` 在每个 arm 上都是 0% 到 19%：先读它的检查，再怪工具。 |
| 安全评审让哪个 arm 失败？ | **评分器 × arm** | `security-review` 在 claude 上是 67% 2/3，单元格的提示显示 `95% 21% 至 94%`。 |
| 最近一次运行的花费和估算一致吗？ | **运行**，**费用** | `62.1 USD 估算 41–58 USD 高于估算`。 |
| 9 月 23 日那次运行为什么降到 27%？ | **每次运行的任务** 和 **运行** | `login-copy` 在那次运行一列中是斜线格，**运行** 在它的通过率下显示 `1 未测量`：那次这个任务的检查不改代码就通过了，所以它的[基线](benchmarks.md#基线)无效，它的 trial 计为计划但未通过。**任务 × arm** 把它标为 `未测量 1/7`。从 **运行** 打开这次运行，查看它的 trial。 |

**最近一次运行** 显示最新一次运行中每个 arm 按结果统计的 trial，以及用量、偏差和它没有测量的任务。**打开这次运行** 会在工作流运行页面打开它的详情。

以上面板属于 **Arm** 标签页。另外两个标签页回答 arm 之间、以及团队修订之间变了什么。下面是 `onboarding-docs`（claude 和 codex 分别带 pull 到的团队资源和不带资源的 [matrix](benchmarks.md#用-matrix-交叉工具和团队资源)），以及前面的 `fix-auth`：

| 问题 | 标签页和面板 | 显示了什么 |
|---|---|---|
| 团队资源对 onboarding 文档帮助有多大？ | **对比**，按 **团队资源** | claude 上 `无团队资源 → 已拉取的团队版本 +41 pp · 95% +16 pp 至 +59 pp`，共 27 个配对 trial，每个通过 trial 的成本 `−60%`。 |
| 对 codex 帮助一样大吗？ | **每对 arm 的差异** | codex 提升 +15 pp，但区间跨过零：这些运行区分不了它的两个 arm。 |
| 资源修好了哪个任务？ | **每个任务** | `oncall-runbook` 带资源后从 1/9 到 7/9；`first-pr-guide` 几乎没变。 |
| auth-tokens skill 对 `fix-auth` 上的 claude 有帮助吗？ | **团队变更**，选 `claude · claude-opus-5-5` | 按提交顺序的三个团队版本上是 67%、62%、70%，没有一个与前一个可区分。点击 `67ee2ce · Add the auth-tokens skill and a security reviewer`：它改了三个文件，`session-fixation` 从 1/12 到 3/12。 |
| 工具更新影响数字了吗？ | **Arm**，**每次运行的通过率** | 一条虚线 `工具已更新 · claude 2.4.0` 标出新版本上的第一次运行。 |

**对比** 列出套件当前版本中只在团队资源、工具、模型、工作流或角色上不同的每两个 arm，并按运行、任务和重复次数配对它们的 trial。只有两边由同一方判定时，一对才计入，与[回归时失败](benchmarks.md#回归时失败)的计法相同：**通过率** 下的 `1 配对 trial · 1 已排除: 评判器已改变 (claude claude-sonnet-5-5 → claude claude-opus-5-5)` 表示评判器对其中一对报告了另一个模型，这一对不计入差异。每一对都被排除的两个 arm 没有差异：**没有可比较配对的 arm** 列出它们，并写明 `2 已排除: 评判器已改变 (…)`。资源效果表在它们的行下面也会这样说明。**团队变更** 跟踪同一工具、模型和工作流在它用 pull 到的资源或某个 ref 运行过的各团队版本上的表现，用本机的团队仓库克隆为每个版本命名，并列出它相对前一个版本改动的 `benchmarks/` 之外的文件。

数字的计算方式：

- 通过率是通过的 trial 数除以计划的 trial 数，与运行自己的表一致。
- 合并统计的数字、任务表和领先者只统计套件当前版本的运行：即最新一次运行了全部任务和 arm 的运行的套件文件和记录版本，**运行** 把这些运行标为 `当前`，所以 `--task` 或 `--arm` 的运行不会取代它。**每次运行的通过率** 也会画出更早的运行，位于一条 `套件已改动` 虚线之后。
- 一个 arm 由它的名称、工具、模型、effort、团队资源、工作流和角色确定。带角色的 arm 在名字下方显示角色，例如 `review 角色`。其中一项改变时，更早的运行是另一条线，标为 `较早的配置`。
- 带角色的 arm 还会显示该角色在生产中的通过率：角色相同的评分器标签，按评分器页面当前的时间窗口和度量统计，附带 95% 区间，并像按角色分组一样标明该角色是作为工作流步骤自己的角色（`步骤`）、成员的角色（`成员`）还是`两者`运行。`review` 为 2/2 时，旁边显示 `生产中: 100% 1/1 · 95% 21%–100% · 无法区分 · 步骤 · review-quality · 30 天 评分器 ↗`。显示`无法区分`、通过率不加粗时，表示该区间与 arm 的区间重叠：这些标签无法区分生产与基准测试。点击 **评分器 ↗** 会打开按角色分组、选中 `review` 的评分器页面。没有标签的角色显示 `该角色没有标签`。
- **各 arm 的通过率** 还会按每次运行自己的表的算法，统计这些运行中该 arm 的偏差和未验证的 trial。偏差是指 prompt 运行时用的工具、模型、团队修订或角色与它的 arm 不同的 trial。
- 区间是 95% Wilson score 区间。两个 arm 的区间重叠时，这些运行区分不了它们。
- **对比** 中的差异基于配对 trial，区间是配对比例的 95% 区间（Newcombe）。区间跨过零时标为 `无法区分`。
- 用量是工具报告了用量的 trial 的中位数。成本按每个 trial 计。
- 每个通过 trial 的成本是 arm 的成本除以它通过的 trial 数。每个 arm 都对照最新一次运行了全部任务和 arm 的运行中的默认 arm，没有时对照它的第一个 arm，配对差异与 **对比** 的计法相同。正确性平均分只统计正确性评分标准有两个以上标签的运行。
- **运行** 中的 **费用** 是一次运行的 agent 和评审声明的花费，旁边是根据更早一次运行做出的估算（套件有更早的运行时）。只有估算完整时才显示 `高于估算` 和 `低于估算`，并且只有每一部分都声明了花费时才显示 `低于估算`。
- teamai 开始记录评审和判定之前的运行记录，在 **评审**、**评审校准** 和 **评分器 × arm** 中不显示任何内容。
- 本机上的运行若也已发布，只显示一次，取本机的副本。

页面只显示运行记录发布的内容，从不显示 prompt、diff 或对话记录。

## 资源（Resources）

资源页列出团队仓库里的每条规则在当前工作区的情况：名称、命名空间、描述，以及 `pull` 是否会把它交付到这里。根规则人人都收到；命名空间规则跟随活跃的知识命名空间；同名根规则被活跃命名空间规则取代时会标注「已取代」；被标签订阅排除的规则也会标注。

技能也按同样方式列出。因为已交付同名副本而未交付的技能，会写明交付的是哪一份，以及哪些角色能交付它，和 [`pull` 的提示](distribution.md#根目录和命名空间里有同名技能)一致：

```text
oncall   sre   未交付
               已改为交付同名技能
               改为交付： skills/ops/oncall
               设置以下任一角色即可获得此副本： sre    选择角色 →
```

宽度小于 1100 px 时，每个技能显示为一张卡片。

### 资源分层

资源分层按类型列出每个工作流、Hook、MCP 服务器、基准测试套件和规则目录的所有定义，以及 `pull` 在当前工作区用的是哪一个：teamai 默认定义、团队仓库根级别，或活跃的命名空间，后一层替换前一层的同名定义。生效的 teamai 默认定义合并成一行。`pull` 用不了的定义会显示 `pull` 打印的原话和修复方法：

```text
工作流  4  WORKFLOW.yaml
名称      层                  形式  状态                                         替换
release   命名空间 payments   文件  生效                                         团队仓库根级别  workflows/release.yaml
release   团队仓库根级别      文件  已被替换 替换者 workflows/payments/release.yaml  —
deploy    团队仓库根级别      文件  重复定义                                     —
                                    workflows/deploy.yaml:1: field "(root)": Workflow "deploy" is defined twice ...
                                    在团队仓库中只保留其中一个，然后 push。
21 个 teamai 默认定义生效                                                        展开
```

状态有：生效、已被替换、此处未启用、未订阅（被标签排除的规则）、已关闭（召回关闭时的召回规则）、无效（同时写明由什么代替运行）、已拒绝，以及本次 pull 暂缓：它本身没有问题，但同类型的另一个定义让这一类型本次不生效，`pull` 保留已安装的版本。

目录所在行的「文件」列出它的文件、大小和可执行标记，合计大小（工作流目录对照 1 MB 上限），`pull` 把它交付到哪里，以及填入目录路径后它运行的命令。MCP 服务器的环境变量只显示名称。规则目录会写明按团队的 `language` 取自哪个文件，以及每个工具从哪里读取 `${TEAMAI_RULE_DIR}`。teamai 的召回规则和团队的 `rules/teamai-recall/` 列在一起：

```text
api-style      rules/api-style/      团队仓库根级别  目录  生效    —   收起
  RULE.md 108 B   RULE.zh.md 55 B   checklist.md 62 B   合计 225 B
  规则正文取自 RULE.zh.md
  pull 将它交付到 ~/work/shop/.teamai/delivered/rules/api-style  已交付
  各工具读取的位置 ${TEAMAI_RULE_DIR}
  claude  ~/work/shop/.teamai/delivered/rules/api-style  从工作树读取
  codex   .teamai/delivered/rules/api-style              从工作树读取
teamai-recall  rules/teamai-recall/  团队仓库根级别  目录  已拒绝
  rules/teamai-recall/ is not used, so teamai's recall rule stays in force: rules/teamai-recall/RULE.md does not contain "Nothing was searched:". Fix the folder in the team repo.
```

规则文件仍在上面的规则列表里。默认 Hook 列出 teamai 的五个提示：各自来自哪里，团队目录改了几个参数和几段文本；展开后逐个对照参数的 teamai 值和团队值并标出改动，以及每段文本按团队语言取自哪个文件。

总览页显示问题数量，并链接到这里：

```text
⚠ 6 个资源问题 · 2 个冲突 · 2 个无效 · 2 个被拒绝。pull 会以已安装的版本、上一个有效版本或 teamai 默认版本代替它们。
查看资源分层 →
```

宽度小于 1100 px 时，每行显示为一张卡片。页面从不显示文件内容、规则或提示词正文，也不显示环境变量的值。

## 人工干预指标（Human Intervention）

每个会话计三种次数：中途打断（`interrupt`）、拒绝工具调用（`toolReject`）、结束后马上用「不对 / 重来 / wrong」这类词纠正（`correction`）。

对于 Cursor，Stop hook 从会话记录中读取用户中止的 `turn_ended` 事件和用户提问。配额与模型错误不计为打断；重复触发 Stop hook 时保留最新累计次数，不重复累加。

团队可以加自己的词：

```yaml
sharing:
  intervention:
    correctionKeywords: [rehazlo, "no era eso"]
```

改完后下次 `pull` 起的新输入才按新词计算。上报到团队的是次数，不是原文。

## 对话量与 Token 用量

会话行上有对话轮数和 token。拿不到用量的工具，token 显示为 0。

7 天趋势只统计你自己的会话：teamai 启动的会话（如工作流步骤）不计入。趋势下方按[运行模式](workflow.md#有人值守与无人值守的运行)拆分最近 7 天结束的会话：有人值守、无人值守，以及记录模式之前的会话 `not recorded`。参见[使用统计上报](reporting.md#按运行模式统计你的会话)。

## Token 与费用（Tokens & Cost）

**Token 与费用**页面回答"这周我的 AI 工具花了多少钱、花在哪里"，范围是所选工作区的最近 7、30 或 90 天（UTC）。默认打开的**本机**视图只统计这台机器的请求，所以同一团队的两位成员看到的数字不同；**团队**视图显示[团队汇总](#团队汇总)：

```text
Tokens & Cost · 7 days
Estimated cost     $3.29    Prior: $2.74 · +20%
Tokens             6M       Input 235.7K · Output 120.7K · Cache 5.6M
Saved by caching   $14.97   Cache reads: 94% of the prompt
Requests priced    92%      107 / 116 · $0.4936 reported by the tool
```

卡片下方是每日柱状图，然后是按 AI 工具、按模型的费用，以及费用最高的十个会话。看板认识的会话以第一条提示词命名，点开可看详情：

```text
By model            AI tool   Requests  Tokens  Cost
claude-opus-5-5     claude    35        1.8M    $1.40
gpt-6.1-sol         codex     20        732.8K  $0.4280
gpt-5.6-sol         pi        8         726.1K  $0.4936
big-pickle          opencode  9         116.8K  Tokens only
```

数字的来源：

- 会话停止时，teamai 从工具自己的会话记录读取每个请求的 token 和模型：Claude Code、Codex、CodeBuddy、WorkBuddy、Copilot CLI、OpenCode、Pi、Oh My Pi、Muse Code 和 agy。agy 不记录模型，所以它的会话只显示 token，没有费用。[工具支持](tool-support.md)的 **Tokens & cost** 列列出覆盖了哪些工具、如何验证的。
- 每个请求按 [LiteLLM 价格表](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)中的 API 标价计价。价格表随 teamai 发布，页脚写明版本。长提示词、fast 模式、Codex 的 flex 层级和一小时缓存写入按各自的价格计算。工具自己上报的费用（如 Pi 和 OpenCode）按原值使用。
- 每个请求保留记录时的费用，之后价格变化不会改写过去的数据。订阅套餐的计费方式不同：把这里的费用理解为同样的工作走 API 的价格。
- **缓存节省**是缓存读取按普通输入计价时会多花的钱。

只有工具未上报费用、且内置价格表也没有该模型的价格时，请求才显示**仅 token**。如果该模型名称是某个已列出模型的别名（例如公司网关使用的名称），在 `~/.teamai/config.yaml`（或某个工作区的配置）中映射，该会话下次停止时会为之前没有价格的请求计价：

```yaml
modelAliases:
  corp-gateway-large: claude-opus-5-5
  corp-gateway-fast: gpt-6.1-sol
```

请求在 `~/.teamai/dashboard/requests.jsonl` 中保留 90 天，每行一个，不含提示词和回复：

```json
{"id":"6f1c…","timestamp":"2026-10-30T09:15:02.118Z","tool":"claude","sessionId":"c1a0de00-…","model":"claude-opus-5-5","inputTokens":40,"outputTokens":600,"cacheReadTokens":30000,"cacheCreationTokens":1500,"costMicros":25660,"costSource":"catalog","priceVersion":"litellm-2026-10-31-b264711","cacheSavingsMicros":114000}
```

最后一次 `teamai uninstall` 会删除这份请求日志。

页面读取 `/api/tokens`，脚本也可以读。最近 30 天还没有价格的模型：

```bash
curl -s 'http://localhost:3721/api/tokens?days=30' | jq -r '.byModel[] | select(.pricedRequests == 0) | .model'
```

### 团队汇总

**团队**视图汇总每位成员的 `teamai pull` 上报到 `teamai-reports` 分支的用量（`stats/<成员>.yaml`），以你上次 pull 时本地 reports 检出的内容为准：

```text
Tokens & Cost · Team · 7 days
Estimated cost     $412.80   Prior: $388.10 · +6%
Prompt tokens      301.2M    Cache reads: 91% of the prompt
All-time tokens    2.4B      Input 41.3M · Output 18.9M · Cache 2.3B · 11 members
Members reported   83%       10 / 12
Not in this total: dana, li · A member who turned usage reporting off or has not reported in this window is left out, not counted as 0.
```

- 成员在时间窗口内上报过，才计入这个窗口。设置了 `usageReportEnabled: false` 的成员，或窗口开始后没有运行过 `teamai pull` 的成员，会列在**未计入此汇总**下；汇总因此少了他们的部分，但不会把他们按 0 计算。
- 上报数据只按天记录提示词 token（输入、缓存读取和缓存写入），所以时间窗口显示**提示词 token**。**累计 token** 是每位成员开始上报以来的全部 token，包含输出。
- HTTP 团队仓库没有 reports 分支，「未归类会话」工作区没有团队，所以两者都没有团队汇总。

脚本可以读取 `/api/tokens/team?days=7`，加上从 `/api/workspaces` 取得的 `&workspace=<id>`。

## 会话产出（Session Outcomes）

总览的**已结束会话的产出**面板显示当前工作区最近 30 天内被使用统计上报计入的会话：产出了 commit、拉取请求或经验的会话占比；按运行模式和产出分行，带每个会话的 token 和干预次数（参见[使用统计上报](reporting.md#你的会话产出了什么)）；以及最近的会话和它们的 commit、拉取请求链接和经验。

会话行和会话详情显示 `teamai contribute` 为该会话记录的经验。它的 commit 和拉取请求在会话空闲达到 [`teamai-finished-sessions` 的 `idle`](scorers.md#teamai-finished-sessions)（团队未修改时为 6 小时）后才计入，那时会话行已离开列表，因此显示在上述面板中。这些 ID、哈希和链接只保存在本机。

## Session Save（会话存档）

```bash
teamai session save
teamai session save --session-id <id>
teamai session save --push
teamai session save --push --force
```

本地写到 `~/.teamai/session-logs/<年-月>.md`。`--push` 把有摩擦或用了至少 3 种工具的会话交到团队的 `teamai-reports` 分支。默认不带 prompt 原文。

## Session 同步与迁移

`teamai session` 在工具之间迁移完整会话，或归档到团队仓库。`session save` 仍是脱敏摘要。

Pi 和 Oh My Pi 会话支持通过工作区的真实路径或指向它的符号链接查找，也支持 Windows 目录联接。

平台：`claude-code`、`codex`、`qoder`、`qoder-cn`、`codebuddy`、`codebuddy-ide`、`cursor`、`workbuddy`、`opencode`（通过 2.0 及以上版本的 `opencode` CLI；作为目标时，目标工作区必须已存在）、`pi`、`omp`（只读的 Pi 系 v3 JSONL）、`copilot`（只读：`~/.copilot` 下 Copilot CLI 的 `session-state` 事件日志，只能作为来源，因为 Copilot 只从它自己的日志恢复会话）和 `agy`（Antigravity CLI 和 Antigravity 2.0，分别从 `~/.gemini/antigravity-cli` 和 `~/.gemini/antigravity` 读取对话；Antigravity IDE 不记录对话的工作区，所以不列出它的会话；只能作为来源，因为 agy 只从 teamai 无法写入的存储恢复对话；读取需要 `sqlite3` CLI）。`teamai session platforms` 查看本机已安装的。 CodeBuddy CLI 和 WorkBuddy 的项目目录名超过 255 个 UTF-8 字节时，使用工具原生的 180 字节前缀和 hash，长工作区路径也能列出、读取和迁移会话。在 Windows 上，`cursor` 和 `workbuddy` 不能作为 migrate 或 resume 的目标：它们要等 `sqlite3` CLI 登记后才会列出会话，所以 TeamAI 直接拒绝，而不是写一份它们永远不显示的副本。

```bash
teamai session migrate <sessionId> -s codebuddy-ide -t claude-code
teamai session migrate <conversationId> -s agy -t claude-code   # continue an agy or Antigravity 2.0 conversation in Claude Code
teamai session migrate --all -s codebuddy -t claude-code   # --limit 可限量
teamai session rollback <id> --platform claude-code
teamai session push --source codebuddy                     # --all：该平台全部工作区
teamai session push --session <id> --source claude-code    # 只推送这一个会话，已脱敏
teamai session pull
teamai session list                                        # --all：全部项目
teamai session list --finished --all                       # 可分享经验的会话；--within 3d
teamai session show <id> --source hermes                   # 其中一个，已脱敏
teamai session show <id> --team-session <name> --author <member>   # 队友推送的会话，已脱敏
teamai session search <query>
teamai session resume <name> --platform claude-code
```

迁移从不覆盖。目标工作区里已有这个会话的副本时（不论是当前还是旧版 TeamAI 写的），`migrate` 输出 `already migrated as <id>`，不写任何东西，你在副本里新加的对话都会保留。要刷新副本，先用 `session rollback <id> --platform <工具> --cwd <工作区>` 删掉它，再迁移一次。`session resume` 遵循同一规则：已恢复到该工作区的会话会输出 `already restored as <id>`，保持原样。

脚本可用 `migrate <sessionId> -s <工具> -t <工具> --json`：stdout 只输出一行，格式与 `teamai workflow` 相同，即 `{ "data": ... }` 或 `{ "error": { "code", "message" } }`；进度信息走 stderr。`data` 包含目标 `sessionId`、`cwd`、`reused` 和 `fidelity` 报告。`error.code` 标明失败原因，如 `no_adapter`（未知工具）、`tool_unavailable`（源工具或目标工具未安装，或其 CLI 无法运行）、`not_found`、`unreadable`，退出码为 1。`--json` 从不询问：缺少会话 id、`-s` 或 `-t` 时以 `prompt_refused` 失败，`--push` 需要 `-y` 或 `--scrub`。

`--dry-run` 只预览。`--scrub` 先脱敏再归档；不加时，交互运行会询问，脚本需要 `-y`。`--all` 超过 10 条要确认（push 为 5 条）。`push --session <id>` 只推送 `--source` 的这一个会话，不限工作区，总会脱敏，也不询问。归档在团队仓库 `teamai-reports` 分支的 `sessions/repos/<repo>/<author>/`，按会话自己的 git remote；否则归入 `_unattributed`。工作流步骤在自己工作树里运行的会话，归到该工作树所属检出目录的仓库下。

### 读取已结束的会话

`session list --finished --all` 列出本机最近 7 天内结束的各工具会话（`--within 3d` 可缩短），不管[会话策略](sharing.md#会话)怎么设，已经用它贡献过经验的会话不列出。`session show` 打印其中一个，不论是不是你自己的会话，脱敏方式与评审读取时相同。两者也能读取 Hermes 这样的 SQLite 存储，读取时需要 `sqlite3` CLI。

```console
$ teamai session list --finished --all
  7c1e5a2b-0000-4000-8000-00000000c001  claude-code  2026-11-05T05:57:02.000Z  Rename the config loader; the deploy key is <REDACTED:anthropic>
  20261104_091523_c1c2c3d4  hermes  2026-11-05T05:57:02.000Z  Why does the pod restart before it is ready

$ teamai session show 20261104_091523_c1c2c3d4 --source hermes
### user
Why does the pod restart before it is ready


### assistant
The readiness probe fires before the cache warms up; raise initialDelaySeconds to 20.
```

加 `--json` 时，`list --finished --all` 输出 `{"list":[{"session","source","ended","prompt"}]}`，`show` 输出 `{"session","source","transcript"}`。`show` 找不到的会话以 1 退出，输出 `{"error":{"code":"session_not_found","message":…}}`。默认工作流 [`teamai-share-learnings-from-sessions`](workflow.md#teamai-share-learnings-from-sessions) 逐个询问是否分享这些会话。

`show --team-session <name> --author <member>` 改为打印队友推送的会话：按 `session list` 打印的名称和推送者，从 `teamai-reports` 中读取本目录仓库的会话，脱敏方式相同；只有两位成员推送了同名会话时才需要 `--author`。先运行 `session pull` 拿到最新的：

```console
$ teamai session show 7c1e2b9a --team-session claude-code_refresh-tokens-past-expiry_20261105 --author ana
```

位置参数必须是推送会话自己的 id，即 `session list --all --suite <dir>` 打印的那个；其他 id 以 1 退出，错误码为 `session_not_found`。`--suite` 从本机已结束的会话（`--finished --all --suite`）或团队推送的会话（`--all --suite`）中，列出 benchmark 套件可以[从中取任务](benchmarks.md#从过去的会话构建套件)的会话。

### 脱敏后的会话保留什么

`--scrub`，以及 teamai 自己发起的每次推送（`push --session`、`workflow publish --sessions`、`score --drain`），还会改写本机路径。一位成员在 `/Users/me/app/packages/api` 里运行了一个会话：

| 成员的记录里 | 归档里 |
|---|---|
| `/Users/me/app/packages/api/src/retry.ts` | `<repo>/packages/api/src/retry.ts` |
| `cat /Users/me/app/skills/review/SKILL.md` | `cat <repo>/skills/review/SKILL.md` |
| `/Users/me/.claude/settings.json` | `~/.claude/settings.json` |
| `/Users/me/other-project/notes.md` | `~/other-project/notes.md` |
| `/private/tmp/claude-502/-Users-me-app/6e64…/tasks/b.output` | `<tmp>/<project>/6e64…/tasks/b.output` |
| `C:\Users\me\app\src\retry.ts` | `<repo>\src\retry.ts` |
| `cat /c/Users/me/app/src/retry.ts` (Git Bash) | `cat <repo>/src/retry.ts` |
| `file:///Users/me/app/README.md` | `file://<repo>/README.md` |
| `/srv/scratch/a.ts`（会话在 `/srv/scratch` 运行，不在任何仓库里） | `<cwd>/a.ts` |
| `src/retry.ts`、`/api/v1/users`、`https://github.com/acme/app` | 不变 |

`<repo>` 是会话运行所在的仓库（不在 git 里时是工作区根目录），`<cwd>` 是不在任何仓库里的会话所在的目录，`~` 是主目录，`<tmp>` 是临时目录。标题、消息、思考、工具调用和工具结果都会改写。不加 `--scrub` 的推送保持记录原样。之前推送时标题里带路径的会话，下一次带脱敏的推送会按改写后的标题重命名：`claude-code_fix-users-me-app-src-retry-ts_20261031` 变成 `claude-code_fix-repo-src-retry-ts_20261031`。

它的 `meta.json` 保存相对于仓库的目录，以及会话启动 hook 在该成员机器上捕获的运行配置：

```json
{
  "origin": { "platform": "claude-code", "author": "<git user.name>", "cwd": "packages/api", "repoIdentity": "github.com/acme/app", "...": "..." },
  "agent": {
    "v": 1,
    "tool": { "name": "claude", "version": "2.1.301" },
    "model": { "requested": "claude-opus-5-5", "reported": "claude-opus-5-5" },
    "team": { "revision": "7a6134a25e74…", "localChanges": false, "selection": { "primaryRole": "backend" } },
    "project": { "commit": "8e04ff430…", "dirty": true },
    "teamai": "0.29.0",
    "driver": "session",
    "fingerprint": "…"
  }
}
```

| 会话运行时的 `cwd` | 归档的 `cwd` |
|---|---|
| `/Users/me/app`（仓库根目录） | `.` |
| `/Users/me/app/packages/api` | `packages/api` |
| `/Users/me/tmp/scratch`（没有仓库，也没有 teamai 工作区） | `""` |
| 已删除的工作流步骤工作树 | `""` |

`session resume` 和工作流交接都恢复到你指定的目录，所以相对 `cwd` 就够了。`_index.json` 里该会话带有 `"teamRevision": "7a6134a25e74…"`。队友可以据此读到该会话当时的技能，或列出在 `main` 以外的团队版本上运行的会话：

```bash
# 在团队仓库克隆中
git show 7a6134a25e74:skills/review/SKILL.md

git fetch -q origin main teamai-reports
git show origin/teamai-reports:sessions/repos/github.com~2Facme~2Fapp/_index.json \
  | jq -r --arg main "$(git rev-parse origin/main)" \
      '.sessions[] | select(.teamRevision and .teamRevision != $main) | "\(.teamRevision[0:7])  \(.sessionName)"'
```

会话的各次捕获不一致，或本机没有捕获时，不写 `agent`：会话在安装 hook 之前就开始了、它的工具不运行会话启动 hook，或捕获已随会话一起清理。工作流步骤的会话没有 `agent`，因为运行记录了每一轮的 `agent`；`session migrate --push` 归档的副本也没有。会话自己的 pull 交付了另一个团队版本时，`agent` 不含 `team`。

session 命令使用本项目安装的团队仓库克隆，没有时使用用户级安装的克隆，所以只有要指向另一个克隆时才需要 `--repo-root`。没有任何安装时，它们输出 `teamai is not set up for this directory.`，提示 `teamai init` 和 `--repo-root`，并以退出码 1 退出。

旧版 teamai 归档在默认分支上的会话仍可在那里读取。`session list`、`search` 和 `pull` 会读取两处，先读 `teamai-reports`，两处都有的会话只列出一次。`session resume` 先读 `teamai-reports`，再读旧归档。teamai 0.28.0 及更早版本只读取默认分支，因此要让每位成员都升级，才能看到队友归档在 `teamai-reports` 上的会话。无人值守任务用 `teamai score --drain` 归档自己的会话（见[会话](sharing.md#会话)）。

另一个 teamai 命令正在写 `teamai-reports` 时，`session push`、`session migrate --push` 和 `session pull` 输出 `Error: Another teamai command is writing teamai-reports`，以退出码 1 退出，不改动该分支。`migrate --push` 会保留它生成的副本。等另一个命令结束后再执行一次。

同一台机器上的 `session push`、`migrate --push` 和 `session pull` 会串行执行归档修改与 Git 发布。后来的命令最多等待十秒，仍被占用时会报告锁路径并提示重试。归档写入失败后，会先删除新文件或恢复原有 transcript 与 metadata，再返回错误；重试沿用会话名。若回滚本身失败，错误会指出保留的备份路径，便于恢复。
