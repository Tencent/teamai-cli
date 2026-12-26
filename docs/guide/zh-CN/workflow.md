# 工作流

> 本文是 [TeamAI CLI 使用指南](../../usage-guide.zh-CN.md) 的一部分。

工作流是团队仓库里的 `workflows/<name>.yaml`，也可以是一个[文件夹](#工作流文件夹)：`workflows/<name>/WORKFLOW.yaml` 加上它需要的文件。它运行命令步骤和提示词步骤，每个步骤在它依赖的步骤之后运行。没有 workspace 的命令是只读的；[工作区](#工作区)说明步骤如何在自己的分支上改代码。[高级工作流](workflow-advanced.md) 介绍并行步骤、循环、`for_each`、到达结局时仍在运行的步骤会怎样，以及完整的表达式语言。

要让每个步骤在团队镜像的容器里运行，见 [Sandbox 运行时](runtime-sandbox.md)。
想让每个提示词步骤作为一个可以旁观的 T3 Code 线程运行，见 [T3 运行时](runtime-t3.md)。
要把提示词步骤作为 Paseo 守护进程的智能体运行，见 [Paseo 运行时](runtime-paseo.md)。

```yaml
schemaVersion: v1alpha1
name: build
description: Compile the project, then run its tests.
steps:
  - id: compile
    command: npm run build
  - id: test
    needs: [compile]
    command: npm test
    output:
      ok: boolean
  - id: review
    needs: []
    prompt_file: prompts/review.md
    agent: reviewer
```

`schemaVersion` 必须是 `v1alpha1`。`name` 必须和文件名一致；工作流文件夹则和文件夹名一致。`description` 必填。每个步骤有唯一的 `id`，并且只能使用 `command`、`prompt`、`prompt_file`、`workflow` 中的一种动作。带有 `end`、`approve` 或 `choose` 的步骤可以省略动作。提示词步骤可选填 `agent`。`output` 沿用已有简写：`string`、`number`、`boolean`、字面量联合、对象，或只含一种元素类型的数组。TeamAI 会用它校验成功命令的 stdout 或提示词工具返回的 `output`。

每个驱动都会把提示词步骤的 `output` 以 JSON Schema 的形式告诉 agent，提示词里不必重复。声明的字段都必填，多出的字段允许。这个步骤：

```yaml
- id: plan
  prompt: "Plan the change for issue #{{ inputs.issue }}."
  output: { summary: string, risk: low | high, files: [string] }
```

收到的提示词后面会说明结果写到哪里，并要求 `output` 是：

```text
a value that matches this JSON Schema: `{"type":"object","properties":{"summary":{"type":"string"},"risk":{"type":"string","enum":["low","high"]},"files":{"type":"array","items":{"type":"string"}}},"required":["summary","risk","files"]}`
```

没有 `output` 的步骤会被要求用一个 JSON 字符串简述做了什么。

本地命令步骤以 UTF-8 读取 stdout 和 stderr。JSON 字符串中的非 ASCII 文本会原样保存到输出中，后续步骤读取时也保持原文。运行 `teamai` 的命令运行的是驱动该步骤的那个 teamai。命令步骤的 stdout 如果是 JSON，就是它的输出。它打印的其他文本只留在你的机器上：最后 200 行（已知密钥会被遮盖）写入该尝试目录下的 `stdout.log`，`workflow start` 和 `workflow resume` 会在 stderr 上给出这个路径。运行记录从不包含这些内容。

提示词步骤可以设置 `model`：`models/aliases.yaml` 中的别名或模型名，不能含空格；也可以是在步骤被租出时渲染出别名或模型名的模板，例如 [`for_each`](workflow-advanced.md#对每一项运行一次步骤) 步骤中的 `"{{ item.model }}"`。模型模板只能读取输入、`item`，以及该步骤所需步骤的输出。文件顶层的 `defaults: { model: fast }` 为其中的提示词步骤设置模型，它不能用模板。提示词步骤使用以下第一个已设置的模型：

1. 步骤的 `model`；
2. 其 agent 定义为该工具设置的模型；
3. `defaults.model`；
4. 工具的默认模型。

步骤的 `model` 替换 agent 的模型和推理强度（effort），保留其他设置。不是别名的模型名使用工具默认的推理强度。被另一个工作流运行的工作流文件使用自己的 `defaults.model`，没有时使用运行它的步骤所在处生效的那个。内联工作流使用外层的。别名没有该步骤工具的模型，或成员的 `~/.teamai/models/aliases.yaml` 关闭了它时，步骤会在工具启动前以 `model_unavailable` 失败。在 OpenCode 1 上，步骤的 `model` 是其 agent 自己的模型且没有推理强度、而 agent 文件设置了 `variant` 且 `mode` 不是 `subagent` 时，也会这样失败，因为 OpenCode 1 会套用那个 variant。OpenCode 2 不从 agent 文件读取模型和 variant，OpenCode 1 的 `opencode run --agent` 也不会启动 subagent，所以驱动在命令行上传入定义自己的模型和 variant。对 `mode: subagent` 的 agent 文件（pull 默认这样写），OpenCode 1 从提示词中获得 agent 的指令，驱动会对此时不生效的文件设置发出警告。租约携带模板渲染后的 `model` 和原样的 `defaultModel`，由驱动解析。模板渲染为空时，租约两者都不带，步骤使用 agent 的模型或工具的默认模型。

提示词步骤或工作流步骤可以列出[评分器](scorers.md)，用来评判它成功的执行：

```yaml
schemaVersion: v1alpha1
name: ship
description: Implement the change, then review it.
defaults:
  scorers: { batch: true }
steps:
  - id: implement
    prompt: Implement the change.
    scorers: [review-quality]
  - id: review
    needs: [implement]
    prompt: Review the change.
    scorers: { names: [review-quality], batch: false }
```

`scorers: { names: [review-quality], sampling: all }` 评判每一个成功的 pass，不管每个评分器的 `samplingRate`，每个 pass 由它自己的 teamai-score 运行评判，运行结束时不等待它们。见[一次运行和它的评审](scorers.md#一次运行和它的评审)。`scorers: { names: [review-quality], start: workflow }` 把其轮次的评分交给工作流自己的步骤，见[在下一步之前拿到标签](scorers.md#在下一步之前拿到标签)。

第一个步骤之后的每个步骤都要用 `needs` 列出它等待的步骤。`needs: []` 表示另起一个没有依赖的分支。每次 `next` 租出文件中第一个依赖都已完成的步骤。`--driver local` 一次运行一个步骤，除非 `workflows.max_parallel` 大于 1，或未设置它时某个 `for_each` 声明的 `max_parallel` 大于 1。某个依赖失败，或所有依赖都被跳过时，该步骤会被跳过。被跳过的步骤不会运行。一个步骤失败不会停止其他分支。没有可运行的步骤时，只要有步骤失败，运行结果就是 `failed`，否则是 `succeeded`。带 [`continue_on_failure: true`](workflow-advanced.md#让步骤失败而不让工作流失败) 的步骤失败时不会让运行失败。缺少 `needs`、`needs` 中的 id 不是本工作流的步骤，或依赖成环，都会让该文件无效。缺少 `needs` 时，即使之前有有效版本，该工作流也没有可运行版本。

步骤可以带 `if` 表达式。表达式为假时跳过该步骤，这不会让运行失败。表达式可以读取 `steps.<id>.outcome`（`success`、`failed` 或 `skipped`）和 `steps.<id>.outputs.<field>`，且只能读取该步骤直接或间接依赖的步骤。可用 `==`、`!=`、`<`、`<=`、`>`、`>=`、`&&`、`||`、`!`、括号，以及字面量 `'text'`、数字、`true`、`false`、`null` 和 `[]`。路径可以用下标读取数组元素，例如 `steps.review.outputs.files[0]`。函数 `length`、`any`、`all` 和 `filter` 读取数组。不存在的值读作 `null`。`false`、`null`、`0` 和 `''` 为假，其他值都为真。`==` 是严格比较，并比较整个值：`'1' == 1` 和 `'Build' == 'build'` 都为假。

依赖失败的步骤，如果 `if` 通过 `outcome` 或 `outputs` 读取了每个失败的依赖，仍会运行。失败步骤没有给出的输出读作 `null`，此时 `steps.check.outputs.text != ''` 为真，该步骤会运行；只想在某个输出上运行时，把它和一个值比较，例如 `steps.check.outputs.text == 'done'`。可以用它做补救：

```yaml
  - id: label
    needs: [check]
    if: steps.check.outcome == 'failed'
    command: gh issue edit 42 --add-label needs-human
```

除非到达某个结局，运行结果仍是 `failed`。`if` 无法解析、读取了未依赖的步骤，或读取了该步骤 `output` 中没有的字段，都会让该文件无效。`if` 恒为假也会让文件无效，此时即使之前有有效版本，该工作流也没有可运行版本。

`teamai pull` 和 `teamai push` 会检查每个文件，并按被运行工作流的可运行版本检查运行它的步骤。`prompt_file` 必须是团队仓库 `prompts/` 下的普通文件，或其[工作流文件夹](#工作流文件夹)里的文件，不能是符号链接。校验时会把文件内容和工作流一起缓存，因此已经开始的运行会继续使用对应修订版，即使源文件后来被修改或删除。新修订版无效时，仍保留上一份有效缓存，前提是这份缓存仍与它运行的工作流相符。这一版 teamai 不认识的字段除外：该工作流没有可运行版本，需要先更新 teamai。

`teamai review --branch <name>` 用同样的规则检查该分支。任一工作流文件无效，或步骤的 `model`、`defaults.model` 是分支的 `models/aliases.yaml` 没有为任何工具映射的别名时，退出码为 1。它不写入任何文件，也不运行工作流。下面这个文件过不了检查：

```yaml
schemaVersion: v1alpha1
name: deploy
description: Ship the release candidate.
steps:
  - id: release
    needs: [biuld]
    command: echo release
```

```text
teamai review --branch feature/deploy
[review] branch feature/deploy: 1 fail, 0 warn, 0 info
  ✖ [workflows] workflows/deploy.yaml:6: field "steps[0].needs": step "release" needs "biuld", which is not a step in this workflow
```

CI 里用一步拦住这个分支：

```yaml
- run: teamai review --branch feature/deploy
```

工作流可以声明具名的 `ends`，每个结局是 `succeeded` 或 `failed`，例如 `ends: { dropped: succeeded, stuck: failed }`。带 `end: <name>` 的步骤成功后，工作流以该结局结束。只有 `id`、`needs`、`if` 和 `end` 的步骤不运行任何内容：它的依赖完成时就结束工作流。到达结局后，所有尚未运行的步骤都会被跳过，运行结果取该结局声明的结果，即使有其他步骤失败。此时 `done` 会带上结局：`{"done":{"run":"<run>","outcome":"succeeded","end":"dropped"}}`。`end` 不在 `ends` 中、有 `end` 但没有 `ends`、声明的结局没有步骤使用，或某个步骤依赖只用于结束工作流的步骤，都会让该文件无效。

工作流可以用和 `output` 相同的简写声明 `inputs`，例如 `inputs: { issue: number, title: string }`。每个输入都必填，除非 `defaults.inputs` 给了它一个值（[给输入设默认值](workflow-advanced.md#给输入设默认值)）。用 JSON 对象传入：`teamai workflow start fix --driver local --inputs '{"issue":42,"title":"Crash"}'`。缺少、多出或类型不对的输入会返回 `invalid_inputs` 并指出字段，且不会创建运行。`if` 可以读取 `inputs.<name>`。

`{{ inputs.<name> }}` 和 `{{ steps.<id>.outputs.<field> }}`（或 `.outcome`）会在步骤开始时填入 `prompt`、`prompt_file` 的文本和 `env` 的值。模板也可以像 `if` 一样对表达式求值，例如 `{{ length(steps.review.outputs.files) }}`。`{{ run.id }}` 是这次运行的 id，在它运行的每个工作流中都相同；`if` 也可以读取 `run.id`。其他 `{{ ... }}` 文本，例如 `${{ secrets.TOKEN }}`，保持原样。紧跟在 `$` 后面的 `{{` 也保持原样，例如讲解 GitHub Actions 的提示词中的 `${{ inputs.version }}`。要在 `$` 后面填入值，请加一个空格：`$ {{ inputs.price }}`。要让任意 `{{` 保持原样，在它前面加一个反斜杠：`\{{ inputs.customer }}` 会填入为 `{{ inputs.customer }}`。字符串原样填入，数字和布尔值填入其文本，对象和数组填入 JSON，`null` 或不存在的值填入空文本。模板只能读取该步骤的 `if` 能读取的内容。

`command` 永远不会被填充。通过 `env` 把值传给命令，只有命令步骤可以有 `env`：

```yaml
  - id: label
    needs: [plan]
    command: gh issue edit "$ISSUE" --title "$TITLE"
    env:
      ISSUE: "{{ inputs.issue }}"
      TITLE: "{{ steps.plan.outputs.title }}"
```

命令在原有环境之上获得这些变量，因此 `$(touch pwned)` 这样的值只是普通文本。变量名必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`。YAML 数字或布尔值按其文本传入。`command` 中出现模板、提示词步骤带 `env`，或 `if`、模板读取了工作流未声明的输入，都会让该文件无效。模板无法解析或读取了不能读取的内容时，即使之前有有效版本，该工作流也没有可运行版本。步骤 id 或字段名中含有 `.` 时也是如此。

命令在 Linux 和 macOS 上由 `sh` 执行，在 Windows 上由 Git Bash 执行，因此 `"$NAME"` 在两边都能用。没有安装 Git for Windows 时，teamai 会发出警告并改用 cmd.exe 执行，此时 `"$NAME"` 不会被展开。

这次运行的步骤启动的每个进程（包括它运行的工作流中的步骤）都会拿到 `TEAMAI_RUN_DIR`：整次运行共用的一个目录，位于 TeamAI 数据目录下、检出目录之外。它在运行期间存在，运行结束时无论如何结束都会被删除，因此步骤之间可以通过它传递文件。重新打开运行的 retry 会再次创建它，内容为空；它重新运行的 `workspace: { confined }` 步骤会连同其 `needs` 中的步骤（以及这些步骤所需的步骤）一起重新运行，由它们重新写入该目录。它重新运行的步骤若在模板中（而不只是在 `if` 中）读取另一步骤的输出、`results` 或 `passes`，且其中含有该目录内的路径，也会连同那个步骤一起重新运行。`workflow retry` 会打印它一并重新运行的其他步骤。

```yaml
schemaVersion: v1alpha1
name: release-notes
description: Collect the commits since the last tag, then draft release notes from them.
steps:
  - id: collect
    command: git log --oneline "$(git describe --tags --abbrev=0)..HEAD" > "$TEAMAI_RUN_DIR/commits.txt"
  - id: draft
    needs: [collect]
    prompt: Draft release notes from the commits listed in the file commits.txt in the directory $TEAMAI_RUN_DIR names.
```

[工作流文件夹](#工作流文件夹)的步骤启动的每个进程还会拿到 `TEAMAI_WORKFLOW_DIR`：这次运行自己的那份文件夹副本，位于 TeamAI 数据目录下，在 Windows 上也使用正斜杠。运行会一直使用开始时的那份副本，之后的 pull 怎样改动文件夹都不影响它。提示词按名字引用它，和引用 `TEAMAI_RUN_DIR` 一样（"the file notes.md in the directory $TEAMAI_WORKFLOW_DIR names"）；teamai 不会在 `prompt` 或 `answer` 文本里替换它。步骤运行的工作流看到的是定义它的那个文件所在的文件夹：内联 `workflow:` 用父工作流的，按名字运行的文件夹工作流用自己的，按名字运行的单文件工作流没有。[`from` 步骤](workflow-advanced.md#运行步骤打印的工作流)打印的工作流看到的是打印它的那个工作流的文件夹。单文件工作流拿不到它。

步骤可以用 `workflow: <name>` 运行 `workflows/` 中的另一个工作流，并用 `with` 传入该工作流的输入：

```yaml
  - id: check
    needs: [plan]
    workflow: check-issue
    with:
      issue: "{{ inputs.issue }}"
      task: "{{ steps.plan.outputs.task }}"
```

`with` 中任意层级的字符串都是模板。恰好只有一个模板的字符串保留其 JSON 类型，所以 `task` 拿到的是对象本身；其他字符串都是文本。步骤就绪时，这些值会按子工作流的 `inputs` 校验，不匹配时该步骤以 `invalid_inputs` 失败。子工作流只能看到自己的输入和步骤。它的步骤代替该步骤运行，并按路径租用，例如 `check.classify`。该步骤的结果就是子工作流的结果。子工作流中的 `end` 只结束子工作流，父工作流通过 `steps.<id>.end` 读取它。子工作流用 `outputs` 返回值，每个值是指向它某个步骤的路径，例如 `outputs: { verdict: steps.classify.outputs.verdict }`，父工作流读取 `steps.<id>.outputs.verdict`。运行工作流的步骤不能有 `output`、`agent`、`model` 或 `env`。

`prompt` 或 `prompt_file` 步骤也可以有 `with`，这样多个工作流可以共用一个提示词文件。这些值遵循同样的规则，提示词用 `{{ with.<name> }}` 读取它们，例如 `Fix {{ with.task }}`。`{{ with.<name> }}` 只在 `with` 中有该名称的步骤的提示词里有效。命令步骤不能有 `with`，应使用 `env`。

`workflow: <name>` 按名称在 `teamai pull` 写入的已校验缓存中查找，而不是在文件中查找。`workflow start` 从该缓存取出运行用到的每个工作流并保存在运行中，因此之后的 pull 不会改变进行中的运行。它还会记录团队检出中团队远端已有的最新提交，以及检出在该提交之后的改动（无论是否已提交）的补丁。运行的[评分器](scorers.md#按需评分)从那里读取，因此运行期间修改评分器不会改变其执行轮次的评判方式，而尚未推送的修改会被之后启动的运行使用。子工作流没有可运行版本，或工作流之间循环调用时，`start` 会报错并指出它们。`teamai pull` 会在父工作流的对应步骤上报告同样的问题，以及与子工作流 `inputs` 不匹配的 `with` 键、读取子工作流未声明的输出或结束名称；出现这种读取时，父工作流也会没有可运行的版本。

步骤也可以直接写出它运行的工作流，把一组步骤当作一个步骤：

```yaml
  - id: check
    needs: [plan]
    workflow:
      ends: { dropped: succeeded }
      outputs: { verdict: steps.classify.outputs.verdict }
      steps:
        - id: classify
          prompt: "Classify {{ inputs.title }} for {{ steps.plan.outputs.task }}."
          output: { verdict: fix | drop }
        - id: drop
          needs: [classify]
          if: steps.classify.outputs.verdict == 'drop'
          end: dropped
```

内联工作流包含 `steps`，以及可选的 `ends` 和 `outputs`，用法与文件中相同。它没有 `inputs`，它所在的步骤也不能有 `with`：它的步骤读取外层工作流的输入，以及外层步骤直接或间接 `needs` 的步骤。内联工作流中与外层步骤同 id 的步骤会遮住外层那个步骤。它的步骤按路径租用，例如 `check.classify`；其中的 `end` 只结束这个内联工作流。内联工作流可以运行工作流文件，也可以再包含内联工作流。

在 `~/.teamai/config.yaml` 中为本机选择无界面工具，或在某个 workspace 自己的 `config.yaml` 中只为它选择（见[成员设置](./reference.md#成员设置)）：

```yaml
workflows:
  tools:
    default: claude
    implementer: codex
```

有 agent 专用配置时优先于 `default`。支持 `claude`、`claude-internal`、`tclaude`、`codex`、`codex-internal`、`tcodex`、`opencode`、`codebuddy`、`workbuddy` 和 `agy`（Antigravity CLI）。CI 可以在单次启动时用 `--tools default=claude,implementer=codex` 覆盖。没有专用配置的步骤依次使用 `TEAMAI_AI_TOOL`、`default`、运行所在 workspace 配置中的 [`ai.tool`](./reference.md#ai-工具aitool)、`~/.teamai/config.yaml` 中的 `ai.tool`。`TEAMAI_AI_TOOL` 或 `ai.tool` 指定的工具不能运行步骤时，步骤会跳过它并给出警告；指定的名称根本不是 teamai 能启动的工具时，步骤以 `tool_unsupported` 失败。命名 agent 从 `teamai pull` 已经部署到该工具、该 scope 目录里的文件读取。

```text
teamai workflow start build --driver local
teamai workflow start build --driver local --tools default=agy   # 所有步骤都在 Antigravity CLI 上运行
```

提示词步骤可以指定自己的工具，以及一个确切的模型：

```yaml
schemaVersion: v1alpha1
name: second-opinion
description: Review the change on another tool, on an exact model.
steps:
  - id: review
    prompt: Review the change.
    tool: codex
    model: { name: gpt-5.5, effort: high }
```

`tool:` 优先于 `--tools`、`workflows.tools`、`TEAMAI_AI_TOOL` 和 `ai.tool`。只有在 `driver.can.tools` 中列出该工具的驱动才会租到这个步骤。使用 `--driver local` 时，工具无法在本机启动的步骤以 `tool_unavailable` 失败。`model: { name, effort }` 运行的就是这个模型和 effort，从不经过 `models/aliases.yaml` 解析；字符串形式的 `model` 仍是别名或模型名。

`--driver local` 在当前检出目录里运行没有 `workspace` 的步骤，除非外层步骤打开了工作区。这里的命令是只读的：退出码为 0，且改了仓库文件、文件权限、符号链接目标、已暂存重命名的新路径、已脏子模块里的文件、暂存区或 HEAD 时，步骤失败，改动留在原地。已有未跟踪目录里的文件变化也算；该目录保持不变时，步骤不会因此失败。`workspace: new` 的步骤在自己的分支上改文件。见[工作区](#工作区)。共用当前检出目录的步骤一次只运行一个。不同工作树里的步骤可以一起运行，上限是 [`workflows.max_parallel`](workflow-advanced.md#并行运行本地命令)。每次 attempt 的 `result.json` 位于当前 scope 的 TeamAI 数据目录中，不在产品检出目录内。驱动调用的 `next` 和 `report` 与下面相同：

```text
teamai workflow start build
teamai workflow next <run> --json '{"driver":{"kind":"local","machine":"host","workspace":"/work"}}'
teamai workflow report <run> --json '{"attempt":"<attempt>","revision":1,"outcome":"success","driver":{"kind":"local","machine":"host","workspace":"/work"}}'
```

`outcome` 可以是 `success`、`failed` 或 `released`。`released` 把步骤退回 pending，不消耗重试。已经上报过的 attempt 返回 `repeated_report`，revision 旧了也一样。运行状态会记住最近上报过的 attempt。更早的 attempt 走其余检查：revision 旧了返回 `stale_revision`，revision 是当前值但不是当前租约的 attempt 时返回 `wrong_attempt`。其他驱动返回 `wrong_driver`。`changes` 的 `branch` 或 `base` 与租约不符时返回 `invalid_report`，步骤仍处于租约中。工作区里的只读步骤上报 `read`（`branch`、`base` 和它读取的 `commit`），而不是 `changes`。它上报 `changes`、成功时没有 `read`、其他步骤上报 `read`，或 `read` 与租约不符时，同样返回 `invalid_report`。`used`（`{"skills":["review-notes"]}`）写明该轮次加载过的团队技能，供它的[评分标签](scorers.md#任意-driver)使用。不是技能名的值会被丢弃，其他形状的 `used` 返回 `invalid_report`。结算了一个[被评分](scorers.md#一次运行和它的评审)轮次的 `report` 或 `next`，其应答带有 `started`：该运行的轮次启动、尚未结束的每个 `teamai-score` 运行，形如 `{run, step, pass, scorers}`；像驱动任何运行一样用 `next` 和 `report` 驱动它们。在它们结束前，每个应答都会再次列出它们。`next` 上的 `runMode`（`attended` 或 `unattended`）是驱动运行其租约时的[运行模式](#有人值守与无人值守的运行)。租约会保留它，所以无论轮次如何结束（包括超时或取消），轮次及其标签都会保留它。其他值返回 `invalid_json`。CLI 不读取的 payload 字段——例如把 `tokens` 拼成 `tokenz`，或来自更新协议版本的字段——会被接受但回报出来：`next`、`report` 和 `respond --json` 的成功信封会带上 `ignored`，先列顶层字段、再列 `driver.<字段>` 和 `changes.<字段>`，只有名字、没有值。没有未读字段时不带这个键，错误信封保持原样。

运行状态保存在所属 scope 的 TeamAI 数据目录里。`next`、`report`、`respond` 和运行控制命令按 id 跨本机已配置 scope 查找，工作流 worktree 内或产品仓库外也可以使用。两个 scope 中都有的 id 返回 `ambiguous_run`。命令结束后进程就退出。本地运行以 `failed` 或 `cancelled` 结束时，退出码是 1。不会留下常驻的工作流进程。运行失败时，stderr 会列出每个失败的步骤、失败原因，以及重试它的命令：

```text
$ teamai workflow start build --driver local
ℹ Run re907e4818f6db47b started. If it stops before it ends, continue it here with: teamai workflow resume re907e4818f6db47b, or hand it to another machine with: teamai workflow publish re907e4818f6db47b
{"data":{"done":{"run":"re907e4818f6db47b","outcome":"failed","record":"published"},"cancelled":[]}}
✖ Step "test" failed: command exited with status 1: FAIL parseVersion handles a leading v: expected "1.2.0", got "v1.2.0"
ℹ Retry it with teamai workflow retry re907e4818f6db47b test, then continue the run with teamai workflow resume re907e4818f6db47b
```

整个运行的限制（例如它的 `timeout` 或 `budget`）不会让某个步骤失败。这时 stderr 会说明运行为什么失败，并给出限制在运行中停下的每个步骤的重试命令：

```text
$ teamai workflow start nightly-small --driver local --tools default=claude
ℹ Run rdcfd8a2eb4ffe5ca started. If it stops before it ends, continue it here with: teamai workflow resume rdcfd8a2eb4ffe5ca, or hand it to another machine with: teamai workflow publish rdcfd8a2eb4ffe5ca
{"data":{"done":{"run":"rdcfd8a2eb4ffe5ca","outcome":"failed","failure":{"code":"budget_exceeded","message":"workflow \"nightly-small\" spent 350 of its 300-token budget"}},"cancelled":[]}}
✖ Run rdcfd8a2eb4ffe5ca failed with budget_exceeded: workflow "nightly-small" spent 350 of its 300-token budget
```

等待 HITL 请求用 `workflow respond <run> <step> <choice>` 回答，失败或卡住的步骤用 `workflow retry <run> <step>` 重试，`workflow cancel <run> [step]` 停止工作，`workflow resume <run>` 继续本地执行，`workflow publish <run>` 让另一台机器接着运行（见[在另一台机器上继续运行](#在另一台机器上继续运行)）。`next` 返回 `lease`、`hitl`、`wait` 或 `done`。参见[HITL](workflow-advanced.md#hitl人在回路中)和[重试、取消和继续运行](workflow-advanced.md#重试取消和继续运行)。

## 工作流文件夹

需要脚本、提示词或说明文件的工作流，可以把它们放在同一个文件夹里：

```
workflows/release/
├─ WORKFLOW.yaml
├─ plan.py
├─ summary.md
├─ notes.md
└─ README.md
```

```yaml
# workflows/release/WORKFLOW.yaml
schemaVersion: v1alpha1
name: release
description: Plan the release, summarise it and open the PR.
steps:
  - id: plan
    command: python3 "$TEAMAI_WORKFLOW_DIR/plan.py"
    output: { version: string }
  - id: summary
    needs: [plan]
    prompt_file: summary.md
  - id: notes
    needs: [summary]
    answer_file: notes.md
    output: { text: string }
```

- `workflows/` 下（根目录或命名空间里，即 `workflows/<ns>/<name>/`）含有 `WORKFLOW.yaml` 的目录是一个工作流，以目录名命名。没有它的命名空间目录仍是命名空间。文件名按原样匹配，所以小写的 `workflow.yaml` 是名为 `workflow` 的工作流。
- 文件夹里的其他文件（包括子目录里的）都属于这个工作流；以 `.` 开头的名字会被跳过。文件夹里的其他 `*.yaml` 不是工作流，pull 对每个文件夹提示一次：`workflows/release/ is a workflow folder; checks.yaml in it is not a workflow`。
- `prompt_file` 和 [`answer_file`](workflow-advanced.md#让成员的-ai-工具给出回答) 指向文件夹里的文件，路径从文件夹根目录算起，可以在子目录里。`..` 或绝对路径会让工作流无效。在文件夹之外，两者都在 `prompts/` 下查找。
- 同一处有同名的文件和文件夹（例如 `workflows/release.yaml` 和 `workflows/release/`）时，该工作流没有可运行版本，直到删掉其中一个。
- `teamai-` 开头的文件夹名只用来替换同名的[默认工作流](#默认工作流)。其他这样的文件夹会被 pull 跳过并警告：`workflows/teamai-release/ is skipped: a teamai- name only replaces a teamai default, and teamai has no workflow named teamai-release. Rename the folder.`
- 文件夹只能包含 UTF-8 文本，总共不超过 1 MB，且不能有符号链接。[运行中的工作流文件夹](workflow-advanced.md#运行中的工作流文件夹)介绍这些限制，以及运行如何保留自己的副本。
- `README.md` 是给人看的。teamai 从不把它交给智能体，pull 为工作流生成的技能也不包含它。
- `teamai status` 把一个文件夹算作一个工作流。在 self 模式下，文件夹位于 `.teamai/workflows/` 下，`teamai push` 会推送其中的每个文件。

## 工作区

没有 `workspace` 的命令是只读的。在工作区之外，它在当前检出目录中运行。退出码为 0，且改了仓库文件、文件权限、符号链接目标、已暂存重命名的新路径、已脏子模块里的文件、暂存区或 HEAD 时，步骤以 `read_only_dirty` 失败，改动留在原地。没有 `workspace` 的无头提示词也一样，除非外层工作流或 `for_each` 打开了工作区。交互提示词会保留人的修改，除非该提示词设置了 `workspace: read-only`。即使 `submodule.<name>.ignore` 或 `diff.ignoreSubmodules` 让 `git status` 不显示子模块的改动，这些改动也算数：只读步骤做了这类改动会失败，写入的步骤会提交子模块的新提交。

在外层步骤打开的工作区里，只读步骤在该工作区中运行，因此测试能看到它所跟随的改动。它读取 `needs` 改动过的分支；`needs` 没有改动任何分支时，读取外层分支。`needs` 改动了不止一个分支时，它以 `workspace_base` 失败：添加一个合并这些分支的步骤，并依赖该步骤。它与该工作区的其他步骤一次只运行一个，使用同样的基准 agent 文件，只有声明了 `continue` 且拥有该工作区的驱动才会领取它。它不提交任何内容。结束后，驱动把工作区恢复成步骤开始时的样子：步骤改动了工作区或离开了它的分支时，改动先保存在 `refs/teamai/kept/<attempt>`，它在子模块里做的提交保存在 `refs/teamai/kept-modules/<attempt>/` 下。然后 worktree 和步骤改动过的子模块重置到它读取的提交，并删除未跟踪文件；退出码为 0 时仍以 `read_only_dirty` 失败。被忽略的文件留在原地。步骤改动过的子模块里有未提交或未跟踪的文件时无法保存，这时什么都不重置。工作区没有恢复时，步骤以 `workspace_base` 失败。步骤开始时工作区就会被标记，所以即使驱动在步骤运行时被杀掉，之后在该工作区的步骤也都会失败，直到你把它放回它的分支、停在那个提交、恢复成步骤开始时的样子，再运行 `teamai workflow retry <run> <step>`。如果步骤开始时工作区已有改动，还要删除失败信息中给出的标记文件。该 pass 记录 `read`：分支、基准和它读取的提交。工作区是新的 worktree，没有 `node_modules` 这类被忽略的文件，所以测试要自己安装依赖，例如 `npm ci && npm test`，除非团队的 [`postDeploy`](distribution.md#团队脚本) 已经安装。

`workspace: new` 在独立的 git worktree 里运行该步骤，分支名带有这次运行、步骤和 pass。步骤会提交它改过的文件。步骤离开了该分支（例如用 `git switch`）时，以 `workspace_base` 失败：不提交也不推送任何内容，worktree 保持步骤离开时的样子。当前检出目录不会被切换、重置或清理。在 `needs` 里列出它的后续步骤，从这些分支的第一个开始，再按 `needs` 的顺序合并其余分支。合并冲突会停在第一处。命令步骤以 `merge_conflict` 失败，消息里写明分支和文件。提示词步骤会被告知哪些文件仍有冲突、哪些分支还没合并。

`workspace: continue` 留在外层 `workflow` 步骤用 `new` 打开的那条分支上。没有 `workspace` 的提示词会沿用这份副本。带 `workspace: new` 的 `for_each` 给每一项自己的分支，因此各项不共用一个 worktree。`steps.<id>.branches` 列出这些分支；某一项有分支时，对应的 `results` 条目带 `branch`。带 `after` 的项从它等待的那些分支开始。顶层的 `workspace: continue` 没有外层 `new` 时，步骤以 `workspace_base` 失败。

步骤看到的是运行开始时那个提交上的 agent 文件：`AGENTS.md`、`CLAUDE.md`、`.agents`、`.githooks`，每个工具的项目目录（如 `.claude` 或 `.tclaude`），项目级 MCP 文件 `.mcp.json` 和 `opencode.json`，以及 Copilot 在 `.github` 下的 agent 路径。前一个步骤提交的 hook 不会在后面的步骤里运行。团队的 skills、rules、agents 和 MCP 随后会交付到这个 worktree，和这个检出目录的其他新 worktree 一样。这些交付的文件不属于该步骤的提交。步骤自己改过的文件会被提交。

teamai 自己提交并推送每个步骤的改动，并关闭 git hook。所有驱动都是如此，包括 `--driver local`。步骤无法埋下一个之后在你机器上运行的 hook，你自己的 `pre-commit` 和 `pre-push` hook 也不会在这些提交上运行。原本放在 hook 里的检查会被跳过：

```text
$ teamai workflow start fix-date --driver local
ℹ Run r7c1d2e3f4a5b6c7d started. If it stops before it ends, continue it here with: teamai workflow resume r7c1d2e3f4a5b6c7d, or hand it to another machine with: teamai workflow publish r7c1d2e3f4a5b6c7d
{"data":{"done":{"run":"r7c1d2e3f4a5b6c7d","outcome":"succeeded","record":"published"},"cancelled":[]}}
```

输出里没有 `husky - pre-commit` 这一行；即使 `npm run lint` 会失败，分支也照样推送。把检查写成一个步骤，让运行在 hook 本该拦下提交的地方失败，或者把它留在 CI 里：

```yaml
schemaVersion: v1alpha1
name: fix-date
description: Fix the date parser, then lint the fix.
steps:
  - id: fix
    workspace: new
    prompt: Fix the date parser.
  - id: lint
    needs: [fix]
    workspace: new        # 从 fix 的分支开始
    command: npm ci && npm run lint
```

检出目录有 `origin`，并且这一步产生了提交时，驱动会推送该分支，步骤失败时也一样。后一次尝试即使没有新提交，只要这个分支上有 `origin` 还没有的提交，仍会再推一次。这包括第一次推送根本没成功，以及 `origin` 上还没有任何分支。推送失败时，成功的步骤以 `push_failed` 失败，并保留 worktree。本身已失败的步骤保留自己的失败，消息里再补充推送失败。没有 `origin`，或 `origin` 已经有这个提交时，运行仍然成功，并报告该分支。

`session: continue` 用同一个工具恢复这一步上一 pass 的会话。`session: { from: <步骤> }` 恢复这一步所依赖的步骤。换成别的工具时，会把会话复制到该工具里，再恢复这份副本。OpenCode 也会拿到副本，但总是新开会话，因为它没有恢复会话的参数。步骤恢复的会话，是最后一个继续它的步骤留下的样子，不管那个步骤在哪个工具或哪台机器上运行。新开会话的步骤（例如 OpenCode 步骤）不会改变后续步骤恢复什么。

在以自己的方式启动智能体的运行时上（例如 T3 或 Paseo），继续会话的步骤会在同一个对话里继续：teamai 让前一个步骤的位置保持打开（不占 `max_parallel`），直到没有剩下的步骤在同一个工作区里继续它，后一个步骤的 prompt 是那个线程或智能体的又一轮。前一个对话已不存在、运行的是另一个工具，或工作在另一个目录时，运行时会开一个新对话，并发出一条说明原因的通知。经由另一个运行时（`through:`）的运行时条目不会保持任何位置打开。使用 skill 驱动时，会启动子智能体的会话宿主把之后的每个步骤都交给完成该对话第一个步骤的那个子智能体，并把带 `session: continue` 的步骤的下一轮交给它第一轮的那个子智能体。

只有共用一个工作区的步骤才会共用一个对话。T3 和 Paseo 给每个顶层步骤各自的 worktree，所以继续另一个步骤的顶层步骤总会开一个新对话，并发出那条通知。要让多个步骤保持在同一个对话里，把它们放进一个带 `workspace: new` 的 `workflow` 步骤，并在每个步骤里继续它的工作区：

```yaml
schemaVersion: v1alpha1
name: plan-and-make
description: Plan a change, then make it in the same T3 thread or Paseo agent.
steps:
  - id: change
    workspace: new
    workflow:
      steps:
        - id: plan
          prompt: Plan the change.
        - id: make
          needs: [plan]
          workspace: continue
          session:
            from: plan
          prompt: Make the change you planned.
```

自己启动沙箱的命令（例如 `docker`）仍然是只读的。它写出去的内容不会变成后续步骤可以合并的分支。

```yaml
schemaVersion: v1alpha1
name: change
description: Change two files on their own branches, then join them.
steps:
  - id: left
    needs: []
    workspace: new
    command: node -e "require('fs').writeFileSync('left.txt', 'L')"
  - id: right
    needs: []
    workspace: new
    command: node -e "require('fs').writeFileSync('right.txt', 'R')"
  - id: join
    needs: [left, right]
    workspace: new
    command: node -e "require('fs').writeFileSync('joined.txt', 'J')"
```

### 在一份副本里工作的工作流

工作流头部的 `workspace: new` 表示它的步骤无论在哪里运行，都在同一份副本里工作。它适合既要单独运行、又要在另一个工作流的副本里运行的工作流，例如一个评审：修复它发现的问题，再评审修复：

```yaml
schemaVersion: v1alpha1
name: review-and-fix
description: Review the branch, fix what the review finds, and review the fix.
invoke: allow
workspace: new
steps:
  - id: review
    workspace: read-only
    prompt: Review the change on this branch against main, and list what must change.
    output: { verdict: pass | fix, findings: [string] }
  - id: fix
    needs: [review]
    if: steps.review.outputs.verdict == 'fix'
    prompt: "Fix these findings: {{ steps.review.outputs.findings }}"
    loop: { back_to: review, max_iterations: 3 }
```

单独启动时，运行在 `teamai/<run>/_run` 上打开这份副本。`review` 读取它，`fix` 提交到它，下一次 `review` 能看到修复。你的检出目录不会改变。运行结束时会给出这条分支：

```text
$ teamai workflow start review-and-fix --driver local --tools default=claude
ℹ Run r3f9a1c27d4e8b605 started. If it stops before it ends, continue it here with: teamai workflow resume r3f9a1c27d4e8b605, or hand it to another machine with: teamai workflow publish r3f9a1c27d4e8b605
{"data":{"done":{"run":"r3f9a1c27d4e8b605","outcome":"succeeded","record":"published"},"cancelled":[]}}
ℹ Run r3f9a1c27d4e8b605 left its changes on branch teamai/r3f9a1c27d4e8b605/_run. Bring them in with: git merge teamai/r3f9a1c27d4e8b605/_run
```

在编码会话中用 `--driver skill` 启动时，运行结束后 agent 会告诉你同一条分支和 `git merge` 命令。

由一个有副本、或者位于副本里的步骤运行时，它的步骤沿用那份副本，不再打开别的副本。下面的 `fix` 提交到 `change` 的分支 `teamai/<run>/change/p1`，拉取请求里既有改动，也有对它的修复：

```yaml
schemaVersion: v1alpha1
name: ship-reviewed
description: Implement an issue, review and fix it, and deliver it for review.
inputs: { issue: number }
steps:
  - id: change
    workspace: new
    deliver: pr
    workflow:
      steps:
        - id: implement
          prompt: "Implement issue #{{ inputs.issue }}."
        - id: check
          needs: [implement]
          workflow: review-and-fix
```

- 由一个外面没有副本的步骤运行时，这个步骤会打开一份，就像它自己写了 `workspace: new`。要得到拉取请求，就给这个步骤加 `deliver: pr`。头部不接受 `deliver`。
- 头部只接受 `new`。运行这种工作流的步骤写了 `workspace: read-only` 时，pull 会拒绝：

```text
⚠ [workflows] workflows/nightly.yaml:6: field "steps[0].workspace": step "check" has workspace: read-only but runs workflow "review-and-fix", whose header says workspace: new, so its steps work in a copy; remove workspace from step "check" so it opens or continues one
```

### 以团队角色运行步骤

打开或沿用工作区的提示词步骤，可以用 `manifest/roles.yaml` 中你本人之外的角色运行。下例中，规划步骤知道规格撰写者知道的内容，评审步骤知道评审者知道的内容：

```yaml
schemaVersion: v1alpha1
name: plan-and-review
description: Plan a change as a spec writer, then review the plan as a reviewer.
steps:
  - id: plan
    role: spec
    workspace: new
    prompt: Write the plan for the change in PLAN.md.
  - id: review
    needs: [plan]
    role: review
    workspace: new
    prompt: Review PLAN.md and list what must change before anyone builds it.
```

用 `teamai workflow start plan-and-review --driver local` 运行它。每个步骤的 worktree 获得其角色和你的项目的 skill、规则、agent、文档、wiki 和经验，并保留你的 hook、MCP 服务器、env 和模型。你的检出目录和配置不会改变，每条分支只包含步骤自己的修改。运行记录在评审步骤上带有 `agent.team.selection.stepRole: review`，位于你的 `primaryRole` 旁边；仪表盘的运行视图把该角色标为步骤的角色。`role` 能写在哪里、步骤何时以 `role_unavailable` 失败，见[以团队角色运行步骤](workflow-advanced.md#以团队角色运行步骤)。

在外层 `workflow` 步骤上为一组步骤设置一次角色，或在 `defaults` 中为整个文件设置。下例中，评审修复改动、评审修复结果并运行 lint，全部在一个以 `review` 运行的副本中进行：

```yaml
schemaVersion: v1alpha1
name: review-fix
description: Fix the change, review the fix and lint it, as a reviewer.
steps:
  - id: review
    role: review
    workflow:
      steps:
        - id: change
          workspace: new
          workflow:
            steps:
              - id: fix
                prompt: Fix what the issue reports.
              - id: look
                needs: [fix]
                workspace: continue
                prompt: Review the fix and write what is still wrong in REVIEW.md.
              - id: lint
                needs: [look]
                workspace: continue
                command: npm run lint
```

`teamai workflow start review-fix --driver local` 在 `change` 打开的副本中运行 `fix`、`look` 和 `lint`，使用评审角色的知识：`lint` 看到的 skill 和规则与提示词步骤看到的相同。运行记录在 `review.change.fix` 和 `review.change.look` 上带有 `stepRole: review`。

打开副本的步骤决定副本的角色，所有延续该副本的步骤都以它运行：

| 打开副本的步骤 | 副本的角色 |
|---|---|
| 设置了 `role` | 该角色 |
| 没有设置，但位于设置了 `role` 的 `workflow` 步骤中 | 最近的这类步骤的角色 |
| 没有设置，外层也没有这类步骤 | 所在工作流文件的 `defaults.role`，否则是运行它的文件的 |
| 以上都不是 | 你的角色 |

打开自己副本的步骤可以使用另一个角色。不在任何副本中的步骤以你的角色运行。pull 会以 `bad_role` 拒绝以不同于副本的角色沿用副本的步骤，以及没有任何打开或沿用副本的步骤采用的 `role` 或 `defaults.role`；以 `bad_session` 拒绝在以不同角色运行的步骤之间使用的 `session.from`。在上例的 `look` 上加 `role: spec` 后，`teamai pull` 会显示：

```text
⚠ [workflows] workflows/review-fix.yaml:17: field "steps[0].workflow.steps[0].workflow.steps[1].role": step "look" has role spec but continues the copy step "change" opens with role review, which every step there runs with; remove role from step "look", or set it on step "change"
```

### 团队工作区

`workspace: { team: { branch } }` 让步骤在团队仓库的一个全新克隆里运行，用于修改团队资源而不是项目的工作。配合 `deliver: pr`，它的 pull request 合入团队仓库的默认分支。

```yaml
schemaVersion: v1alpha1
name: tighten-rule
description: Tighten one team rule, as a pull request on the team repo.
inputs: { rule: string }
steps:
  - id: tighten
    workspace: { team: { branch: "tighten/{{ inputs.rule }}" } }
    deliver: pr
    prompt: "Make rules/{{ inputs.rule }}.md shorter and more precise. Change no other file."
```

```text
teamai workflow start tighten-rule --inputs '{"rule":"backend"}'
  克隆团队仓库                     origin 有 tighten/backend？从它继续，并合并 main
                                   否则从 main 新建分支
  在克隆里运行步骤                 self 模式下在项目仓库克隆的 .teamai/ 里
  提交、检查、推送 tighten/backend  以克隆时看到的分支顶端作为 lease
  打开合入 main 的 pull request    或更新已经打开的那个
```

- `branch` 只能读取 `{{ inputs.* }}` 和步骤所需步骤的输出，例如 `teamai/tasks/{{ steps.draft.outputs.id }}`，这样之后给出相同值的运行会沿用同一个分支和 pull request。它在步骤被租用时渲染。不写时，步骤使用运行为该步骤和 pass 命名的分支。分支是团队仓库的默认分支，或者 git 无法用它命名分支时，步骤以 `workspace_base` 失败。
- 分支和默认分支冲突时，步骤在运行前以 `merge_conflict` 失败。把默认分支合并进它，或者删除它。
- 只有只运行一次的 command 或 prompt 步骤能用它，`workflow` 步骤和 `for_each` 不行；它也不能列 `scorers`，因为步骤报告后克隆就被删除了。它也不带 `role`，外层 `workflow` 步骤的也不继承，因为它在自己的克隆里运行，而不在那个步骤的副本里。本地驱动运行它；在会启动子 agent 的会话宿主上，skill 驱动也运行它：command 在它的后台 runner 里运行，prompt 由在克隆里工作的子 agent 运行。`workflow publish` 会拒绝它的运行，因为克隆只在那台机器上。
- 推送前，提交必须是 `teamai pull` 会接受的：改动的每个文件都在 pull 放置的目录里（`skills/`、`rules/`、`scorers/`、`benchmarks/` 等），不能是符号链接或子模块，也不能是克隆里某个符号链接也指向的文件，因为步骤可能经由那个符号链接的路径写了它；benchmark 文件必须在 pull 读取的套件里，即带 `SUITE.yaml` 的 `benchmarks/<suite>/` 或 `benchmarks/<namespace>/<suite>/`；pull 不能拒绝默认分支上原本接受的任何文件，比如步骤删掉了某个工作流所用的评分器。否则步骤以 `push_failed` 失败，逐个列出文件和原因，什么也不推送。
- 步骤运行期间队友推送到该分支的提交会让步骤以 `push_failed` 失败。origin 保留那个提交，下一次运行从它开始。
- 分支的内容和默认分支相同时（比如它的 pull request 已被 squash 合并），步骤什么也不推送，也不打开 pull request。
- 成员的团队仓库被 `teamai pull` 或 `push` 占用时，打开 pull request 会等待。

### 发布到数据分支

在 `workspace: { team: { branch: teamai-reports } }` 里的步骤上设 `deliver: publish`，会把步骤暂存的内容发布到这个数据分支，不开 pull request。`teamai-score` 的 `publish` 步骤就这样发布标签。

```yaml
schemaVersion: v1alpha1
name: share-standup
description: Publish this member's standup note for the month to teamai-reports.
inputs: { member: string, note: string }
steps:
  - id: standup
    workspace: { team: { branch: teamai-reports } }
    deliver: publish
    command: |
      mkdir -p "standups/$MEMBER"
      printf '%s\n' "$NOTE" >> "standups/$MEMBER/$(date -u +%Y-%m).md"
      git add "standups/$MEMBER"
    env: { MEMBER: "{{ inputs.member }}", NOTE: "{{ inputs.note }}" }
```

```text
teamai workflow start share-standup --inputs '{"member":"alice","note":"Shipped the retry fix."}'
  检出 origin 顶端的 teamai-reports      取自本机对它的检出；从不合并 main
  在那里运行步骤                         它暂存 standups/alice/2026-11.md
  检查它暂存了什么                       只能是 alice 自己的文件
  应用、提交并推送                       持有那个检出的锁；origin 变动时 rebase 后再推
```

- `branch` 是 `teamai-reports` 或 `teamai-learnings`，原样写出。pull 以 `bad_delivery` 拒绝别的分支，也拒绝团队工作区之外的 `deliver: publish`。
- 只发布步骤暂存的内容，且只限成员自己的文件：路径第二段去掉扩展名后等于成员用户名的文件，例如 `scores/alice/2026-11.jsonl` 或 `votes/alice.yaml`。其他任何文件或删除都会让步骤以 `push_failed` 失败，什么也不发布。
- 什么也没暂存的步骤会成功，也不推送。它的运行不产生副本、不开 pull request，`workflow publish` 会接受它。
- 在[隔离运行](workflow-advanced.md#隔离运行)里，例如基准测试运行，步骤就绪后会被跳过，它的 `message` 说明原因，因此不需要任何驱动提供团队工作区。
- 离线、另一个 teamai 进程正在写该分支、团队仓库是 http，或者 origin 改动了步骤暂存的内容时，步骤成功，消息说明数据待发布。步骤暂存的内容留在本机，作为一个提交，或作为 `<data home>/data-branches/<branch>/pending/` 下的补丁，下一次 `teamai pull`、`teamai score --push` 或 `teamai score --drain` 会发送它。下一个发布到该分支的步骤会从这些数据开始，并先按顺序发送它们，再发送自己的。补丁已在该分支上、且就在它所针对的位置时会被丢弃。只在文件末尾追加行的补丁（例如一条笔记），若因另一个步骤先在那里追加而无法再应用，会被追加到这些文件当前内容的末尾。其他无法再应用的补丁留在那里：步骤的消息和发送时都会说出该文件，并提示在该分支的检出中手动应用它（`git apply --3way <patch>`）、推送，然后删除它。`teamai score --drain` 会说出哪个分支的数据仍待发布，并以 1 退出。
- 本地驱动运行它；在会启动子 agent 的会话宿主上，skill 驱动也运行它。

### 限定在一个目录里的提示步骤

`workspace: { confined: <dir> }` 让提示步骤的工具只读一个目录，别的都不读：不读检出、团队 env，也不读任何会话。前面的步骤在 `$TEAMAI_RUN_DIR` 下写好这个目录，放进证据和一个 `confined.json`，说明该步骤需要多强的隔离。判断只能依据这些证据时用它。

```yaml
schemaVersion: v1alpha1
name: judge-change
description: Judge the last commit from its diff alone.
steps:
  - id: evidence
    command: |
      mkdir -p "$TEAMAI_RUN_DIR/evidence"
      git show HEAD > "$TEAMAI_RUN_DIR/evidence/change.diff"
      echo '{"level":"best-effort"}' > "$TEAMAI_RUN_DIR/evidence/confined.json"
  - id: judge
    needs: [evidence]
    workspace: { confined: evidence }
    prompt: Read change.diff. Answer pass when the change does one thing and tests it, else fail.
    output:
      verdict: pass | fail
```

```text
teamai workflow start judge-change --driver local
  evidence    在 $TEAMAI_RUN_DIR/evidence 写入 change.diff 和 confined.json
  judge       本机第一个达到该级别的工具在这个目录里运行，
              不带团队 env，也不保留会话；它的回答就是输出
```

- `<dir>` 可以是模板，读取输入、`item` 和该步骤所需步骤的输出。它在步骤被租用时渲染，相对路径位于 `$TEAMAI_RUN_DIR` 下。目录在它之外、是符号链接，或没有可读的 `confined.json` 时，步骤以 `confined_invalid` 失败，并说明怎么修。
- `confined.json` 是 `{ "level": "verified" | "best-effort", "prefer": "<tool>" | ["<tool>", …], "require": "<tool>", "schema": "<file>" }`，`prefer` 和 `require` 最多写一个。`verified` 只在 TeamAI 检查过其受限启动的工具版本上运行，例如 Claude Code 2.1.308、Codex 0.163.0 或 OpenCode 2.1.2；`best-effort` 可在 TeamAI 能受限启动的任何工具上运行，例如 Cursor。`prefer` 最先尝试；列表按其顺序尝试。`require` 让步骤只在该工具上运行，并等待提供它的驱动，benchmark 的评判就是这样。`schema` 是该目录里的一个 JSON Schema 文件，回答要符合它。级别由写证据的步骤决定：工作流文件不能设置或降低它。
- 该步骤只运行一个提示，一次。pull 拒绝把 `workspace: { confined }` 用在命令步骤或 `workflow` 步骤上，也拒绝它与 `for_each`、`scorers`、`requires.env`、`agent`、`tool`、`session`、`role`、`interactive` 或 `deliver` 同时出现。它可以设置 `model`：本机没有一个达到其级别的工具能解析该模型时，步骤保持待处理。
- 本地 driver 运行它；[driver 定义](runtime-protocol.md#回答限定提示的运行时)在回答限定提示的运行时上运行它；没有这种运行时而定义列出了 `tools` 时，用本机的工具。只剩这类步骤而本机没有工具能运行时，它以 `confined_pending` 停下，并说明缺什么；让那个工具可用后，运行 `teamai workflow resume`。在编程会话中，会话所用工具在本机达到 `verified` 时，skill driver 在后台用它运行该步骤，否则交给只读这个目录的新子 agent，以 `best-effort` 运行。会话宿主不能启动子 agent 时，若 TeamAI 能以受限方式运行会话所用工具且它在 PATH 上，它在后台用该工具以 `best-effort` 运行该步骤。使用 `--no-judge`，或在这样的会话宿主上而不能这样运行该工具时，该步骤等待其他 driver。
- 该步骤记录 `confined`：工具、工具报告的模型和 effort、TeamAI 测得的隔离级别、工具拥有的访问权限，以及用量。成功的报告没有记录，或记录中的工具不在租约提供的工具里，或隔离级别低于该步骤的级别时，步骤以 `confined_report_mismatch` 失败。

## 交付 PR

在写分支的步骤上设置 `deliver: pr`，步骤成功后 TeamAI 会从这条分支开一个 pull request，并且从不合并它。设置了 `workspace: new` 或 `continue` 的步骤会写分支，位于已开分支的工作流中的提示词步骤也会。交付的命令必须设置 `workspace`，因为没有 `workspace` 的命令是只读的。设置了 `workspace: new` 的 `workflow` 步骤为它的全部步骤只交付一次自己的分支。其中写自己分支的步骤，需要有后续步骤通过 `needs` 合并那条分支，或者自己设置 `deliver: pr`。否则交付以 `delivery_failed` 失败，因为 pull request 会漏掉那部分工作。`for_each` 步骤的每个 item 各自交付自己的分支。

```yaml
schemaVersion: v1alpha1
name: ship-issue
description: Implement an issue for review.
inputs: { issue: number }
steps:
  - id: change
    workspace: new
    deliver: pr
    prompt: "Implement issue #{{ inputs.issue }}."
```

会以只读方式运行的 `deliver: pr` 步骤无法通过校验；设置了 `deliver: pr` 的 `workflow` 步骤（无论是否 `for_each`），若其工作流中没有步骤写分支，也无法通过校验。运行若会从 detached HEAD 开始，`workflow start` 会拒绝它，因为 pull request 没有可以合入的分支。请先检出一个有名称的分支。

步骤成功时，驱动已经像对任何可写步骤一样推送了分支，步骤进入 `delivering` 状态，需要它的步骤会等待。下一次 `teamai workflow next`（无论哪个驱动调用）会查找从这条分支合入目标分支的已打开 pull request，没有时才新开一个。新开的 pull request 在分支只改动一个文件时标题为 `<workflow>: <file>`，例如 `teamai-session-to-task: benchmarks/fix-auth/tasks/refresh-race.yaml`，否则为 `<workflow>: <step>`。写同一条分支的另一个步骤仍在运行时，交付会等它上报，这样 TeamAI 会在开出或接受 pull request 之前检查那个步骤的提交。因崩溃而中断的运行，会找到之前开的 pull request，不会再开第二个。被另一台机器接管的运行也是如此，除非交出运行的机器此刻仍在开 pull request；GitHub 和 GitLab 会拒绝这样的重复请求。TeamAI 在 GitHub、GitLab、TGit 和 GitCode 的 origin 上开 pull request，使用 provider 的 CLI 或 token 已有的登录，从不弹出登录提示。在其他 origin 上（例如通用 Git 主机或 CNB），它不开 pull request，步骤失败并写明分支。

pull request 合入这条分支来源中最近一条已经交付过的分支，没有时合入运行开始时的分支。分支首先来自其 `for_each` item 的 `after` 分支，然后依次来自 `needs`。子工作流的第一个步骤来自运行它的步骤的 needs。跳过的步骤没有写分支，会被越过。因此每个 pull request 只显示它所合入的分支之后的工作。

循环中 `workspace: new` 步骤的每个 pass 都有自己的 `/p<pass>` 分支，因此各开一个 pull request。之前的 pull request 保持打开，这是有意为之。在同一条 `continue` 分支上循环的步骤只有一个 pull request。

设置了 `deliver: pr` 的步骤，若其分支相对运行的基准提交没有新提交，仍然成功，但不开 pull request。后续步骤读取 `steps.<id>.pr` 区分这两种情况：步骤开出或接受了 pull request 时，它是 `{ url }`，否则是 `null`。下面的 `fix-ci` 在 `patch` 没有改动时以 `nothing-to-fix` 结束，有改动时给 pull request 加标签：

```yaml
schemaVersion: v1alpha1
name: fix-ci
description: Fix the failing e2e tests on this branch, and open a pull request only when something changed.
ends: { fixed: succeeded, nothing-to-fix: succeeded }
steps:
  - id: fix
    workspace: new
    deliver: pr
    workflow:
      steps:
        - id: patch
          prompt: Run npm run test:e2e and fix what fails. Change nothing when every test passes.
  - id: nothing-to-fix
    needs: [fix]
    if: steps.fix.pr == null
    end: nothing-to-fix
  - id: fixed
    needs: [fix]
    if: steps.fix.pr != null
    env: { PR: "{{ steps.fix.pr.url }}" }
    command: gh pr edit "$PR" --add-label ci-fix
    end: fixed
```

```text
$ teamai workflow start fix-ci --driver local
{"data":{"done":{"run":"rbd14d10aae2a1430","outcome":"succeeded","end":"nothing-to-fix","record":"published"},"cancelled":[]}}
$ teamai workflow start fix-ci --driver local
{"data":{"done":{"run":"rdd649ecb3eeb7403","outcome":"succeeded","end":"fixed","prs":["https://github.com/fixture/app/pull/1"],"record":"published"},"cancelled":[]}}
```

设置了 `deliver: pr` 的 `workflow` 步骤也有 `pr`，它的工作流可以通过 `outputs` 把它传出去。`for_each` 步骤由每个 item 各自交付，因此 `pr` 在 `results` 的每个条目上，例如 `steps.build.results[0].pr.url`。循环的步骤上，`steps.<id>.pr` 是最新一个 pass 的，`steps.<id>.passes[n].pr` 是每个 pass 的。在没有 `deliver: pr` 的步骤上读取 `pr`，pull 会拒绝。

开出或接受 pull request 之前，TeamAI 将交付的提交与运行的基准提交比较。修改 CI 配置（例如 `.github/workflows` 或 `.gitlab-ci.yml`）、hooks、任意层级的 `AGENTS.md` 或 `CLAUDE.md`，或任一工具的 agent、rule、MCP 文件，步骤会以 `protected_path` 失败，消息列出这些文件。这些路径就是工作区步骤从运行基准获得的 agent 文件，再加上 CI 和 hook 路径。删除和重命名也算，分支从前序步骤带来的修改也算。之后运行 `teamai workflow retry <run> <step>`，会在新的 pass 中重新运行这个步骤。如果修改只来自另一个步骤之后在共享分支上记录的提交，步骤改为以 `delivery_failed` 失败，重试也不会重新运行它。消息会说明如何只交付该步骤自己的提交，或如何在新分支上重新运行那条分支的步骤。

其他交付失败会让步骤以 `delivery_failed` 失败。消息说明出了什么问题、工作保存在哪条分支，并给出重试命令。修复原因（例如 provider 的凭据）后，运行 `teamai workflow retry <run> <step>`，再运行 `teamai workflow resume <run>`，或让驱动调用 `next`。重试会再次交付同一条分支，不会重新运行步骤。运行在开 pull request 期间被取消时，这个 pull request 无法收回。运行会列出它，步骤保持 cancelled。

如果 origin 没有要交付的分支，TeamAI 不会打开请求。失败消息会指出缺失的分支和要推送到该分支的提交，然后给出重试命令。

如果主机可能已打开请求，但 TeamAI 无法确认，步骤会以 `delivery_failed` 失败，且不记录 URL。运行消息中的重试命令。TeamAI 会先查找已有请求，再尝试打开请求。

自己开 pull request 的驱动（例如在另一台机器上的驱动）把它作为 `changes.pr_url`，和步骤的其他 `changes` 一起上报。TeamAI 保留不含凭据、不超过 512 个字符的 `https` URL，并去掉 query 和 fragment。在 origin 自己的主机上，URL 必须是这条分支合入目标分支的已打开 pull request；TeamAI 无法向主机核对的 URL 会被丢弃，之后由交付自己查找已打开的 pull request。其他主机上的 URL（例如私有审查服务）原样保留。TeamAI 不保留的 URL 会被丢弃；没有交付使用的 URL 也会被丢弃：来自未设置 `deliver: pr` 的步骤、来自失败或被 released 的步骤，或分支相对运行基线没有变更时的 URL。report 仍会被接受，其信封列出 `"dropped":[{"field":"changes.pr_url","reason":"…"}]`，不包含 URL 本身。随后这条分支像其他驱动的分支一样交付。

### 运行留下的分支

运行成功后，会在本地和 `origin` 上删除每个 `teamai/<run>/…` 分支，只要它的提交已被一个保留下来的分支包含。它保留 pull request 的分支，以及最终副本：工作流头部写了 `workspace: new` 时是运行副本 `teamai/<run>/_run`，否则是最后一个有改动的步骤的分支。失败或取消的运行保留所有分支和 worktree，方便你查看它做了什么。

```text
# ship：left 和 right 各写一个分支，join 合并两者
$ git branch --list 'teamai/*'          # join 结算时
  teamai/r9ae70cdd87f258db/join/p1
  teamai/r9ae70cdd87f258db/left/p1
  teamai/r9ae70cdd87f258db/right/p1
$ git branch --list 'teamai/*'          # 运行成功后
  teamai/r9ae70cdd87f258db/join/p1
```

删不掉的分支（例如 origin 上受保护的分支，或 teamai 检查之后又被其他机器推送过的分支）会保留，运行给出警告：

```text
⚠ Branch teamai/<run>/build-1/p1 of run <run> was not deleted on origin: <reason>. teamai doctor --fix tries again.
```

运行结算后超过 `workflows.retention`，`teamai doctor --fix` 会移除它留下的内容：本地和 origin 上的分支、worktree、teamai 保存在 `refs/teamai/kept/` 下的提交，以及基准固定分支 `teamai/<run>/base`。pull request 的分支会保留。包含另一个 worktree 的 worktree（例如在它里面启动的运行的 worktree）会连同它的分支一起保留，直到那个 worktree 不在了。它也会找到其他机器发布到 `teamai-reports` 的运行，在其所有者保留到的时间再过一周后，删除它们在 origin 上的分支，这样所有者在那之前刚开始的 retry 有时间完成。再次运行的运行，或被其他成员接手但尚未结束的运行，会保留全部内容。没能移除的内容，下一次 `doctor --fix` 会再试。默认值为 `14d`，`never` 表示全部保留。这是一个[成员设置](reference.md#成员设置)，机器或工作区可以设置自己的值：

```yaml
# teamai.yaml
workflows:
  retention: 30d
```

```yaml
# ~/.teamai/config.yaml
workflows:
  retention: 7d
```

```text
$ teamai doctor
ℹ Member settings:
  workflows.retention: 7d, from the user config /home/ana/.teamai/config.yaml, also this machine's (the team says 30d)

$ teamai doctor --fix
ℹ Removed what 2 workflow run(s) left behind (workflows.retention 7d, from /home/ana/.teamai/config.yaml):
ℹ   r9ae70cdd87f258db (settled 2026-10-27T19:39:13.771Z): teamai/r9ae70cdd87f258db/join/p1
ℹ   rbcc5a67473d24a48 (settled 2026-10-27T19:39:16.700Z): teamai/rbcc5a67473d24a48/fail/p1, teamai/rbcc5a67473d24a48/left/p1, worktree /home/ana/app/.teamai/workflow-worktrees/teamai-rbcc5a67473d24a48-fail-p1-84c932947390
```

`doctor --fix` 只以 origin 当前的 `teamai-reports` 为准。origin 无法访问，或其他 teamai 进程正在写 `teamai-reports` 时，它不处理发布在那里的运行，并说明原因：

```text
⚠ teamai-reports could not be fetched from origin (fatal: unable to access 'https://git.example.com/team/app.git/': Could not resolve host: git.example.com), so runs published there are not swept this time. teamai doctor --fix tries again.
```

运行第一次结算时，teamai 会记下它留下的内容保留到何时：那次结算时间加上当时生效的保留期，记在运行和它在 `teamai-reports` 上的记录里，字段为 `retainedUntil`（`never` 时没有）。retry 之后运行再次结束，这个时间也不会变，所以保留期从运行第一次结束时算起。过了这个时间，retry 不再重新打开该运行，因为本机或其他机器上的 `doctor --fix` 可能已经移除了它的分支。请重新启动工作流：

```text
$ teamai workflow retry r1ddcd1ca66beb067 finish
{"error":{"code":"run_expired","message":"Run r1ddcd1ca66beb067 was not reopened: workflows.retention kept what it left until 2026-10-27T09:12:40.118Z, counted from when it first ended, so teamai doctor --fix may have removed its branches. Start the workflow again: teamai workflow start review"}}
```

其他机器发布的运行如果没有 `retainedUntil`（例如旧版 teamai 结算的运行），会留在 origin 上。之后设置更长的保留期或 `never`，本机较早的运行会保留得更久，但 retry 仍在它们的 `retainedUntil` 处停止。

本机正在删除某个运行的分支时（`doctor --fix` 或运行成功时），对该运行的 retry 会返回 `busy`：`Cleanup of run <run> is removing its branches, so it was not reopened. Try again shortly: teamai workflow retry <run> <step>`。

重试一个已成功的运行时，会先在 origin 和本地按运行记录的提交，恢复清理从任一处删除的该运行分支，因为运行还要用到它们。在认领了该运行的机器上也是如此。有分支未能恢复时，运行不会重新打开，返回会写明是哪个分支以及原因：

```text
$ teamai workflow retry r1ddcd1ca66beb067 decide
{"error":{"code":"branches_not_restored","message":"Run r1ddcd1ca66beb067 was not reopened: not every branch the run recorded is back at the commit it recorded. Branch teamai/r1ddcd1ca66beb067/change/p1 is not back on origin: remote: creating teamai/* branches is not allowed\nTo https://git.example.com/team/app.git\n ! [remote rejected] f8cbcf2714e92aedb57f34f65896b0df926a1661 -> teamai/r1ddcd1ca66beb067/change/p1 (pre-receive hook declined)\nerror: failed to push some refs to 'https://git.example.com/team/app.git'. Try again once that is fixed: teamai workflow retry r1ddcd1ca66beb067 decide"}}
```

既不是时长也不是 `never` 的值会被跳过并给出警告，由下一级决定。TeamAI 从不删除 pull request 的分支：请在代码托管平台上开启合并后自动删除头分支的选项。

### 从 CI 启动

GitHub Actions 作业可以用本地驱动启动运行，运行会在无人值守的情况下交付它的 pull request。把工作流放进团队仓库。给作业一个 token，它要能读取团队仓库、向产品仓库推送分支，并在产品仓库开 pull request。下面的作业从 `WORKFLOW_TOKEN` secret 读取它，从 `TEAM_REPO` 变量读取团队仓库的 URL。runner 还需要运行提示词步骤的工具，并且已经登录，`--tools` 为这次启动选择它。

```yaml
on: { issues: { types: [labeled] } }
concurrency: ship-issue-${{ github.event.issue.number }}
jobs:
  ship:
    runs-on: ubuntu-latest
    env:
      TEAM_REPO: ${{ vars.TEAM_REPO }}
      GH_TOKEN: ${{ secrets.WORKFLOW_TOKEN }}
    steps:
      - uses: actions/checkout@v5
        with: { ref: main, token: "${{ secrets.WORKFLOW_TOKEN }}" }
      - run: npx teamai-cli init "$TEAM_REPO" --scope workspace
      - run: npx teamai-cli pull
      - run: npx teamai-cli workflow start ship-issue --driver local --tools default=claude --auto-approve --inputs '{"issue":${{ github.event.issue.number }}}'
```

`--auto-approve` 对可选的 `approve` 请求回答 yes，对可选的 `choose` 请求选择默认值。无人值守的作业里没人能回答必需的请求，因此作业会在该步骤[把运行交给人](#运行需要人参与时)，并以 0 退出。要从另一条分支启动运行（例如 CI 失败的分支），请按分支名检出它，例如在 `pull_request` 事件中使用 `ref: ${{ github.head_ref }}`。默认的 `pull_request` checkout 是 detached merge commit，`workflow start` 会拒绝它。TeamAI 不安装触发器，也不等待 CI 或合并。

### 从 CI 接手交出的运行

运行器作业不自己启动运行，而是把成员[交给它](#把运行交给运行器)的运行跑完。在 self 模式下（`teamai init .`），业务仓库同时也是团队仓库，作业自己的 token 就能访问两者，因此不需要个人 token：

```yaml
# .github/workflows/teamai-runner.yml
on:
  workflow_dispatch:
  schedule: [{ cron: "*/15 * * * *" }]
concurrency: teamai-runner
jobs:
  run:
    runs-on: ubuntu-latest
    permissions: { contents: write, pull-requests: write }
    env:
      TEAMAI_MODE: unattended                                 # CI 已经设置了它；在 VM 上用 cron 运行的作业需要它
      GH_TOKEN: ${{ github.token }}                           # deliver: pr 用它开 pull request
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}     # 提示词步骤所用工具的密钥
      SIGNING_KEY: ${{ secrets.SIGNING_KEY }}                 # 它应接手的运行中每个 requires.env 键
    steps:
      - uses: actions/checkout@v5
      - run: npm install -g @anthropic-ai/claude-code         # --tools 指定的工具
      - run: git config --global user.name acme-runner && git config --global user.email runner@acme.example
      - run: npx teamai-cli init . --provider git && npx teamai-cli pull
      - run: npx teamai-cli workflow resume --next --tools default=claude --auto-approve
      - if: always()
        run: npx teamai-cli score --drain                     # 评审并发布被中断的作业留下的内容
```

每个作业最多接手一个运行，下一个由下一次定时触发接手。`git config user.name` 是运行器的成员名：团队分配角色时，把它列进 [`.teamai/manifest/members.yaml`](distribution.md#在团队仓库里分配角色)（团队仓库单独存在时是 `manifest/members.yaml`）。团队仓库与业务仓库分开时，需要一个能向团队仓库推送的凭据（`teamai-reports` 在团队仓库里），例如在 `teamai init <team repo URL> --provider git` 之前配置好、带写权限的部署密钥。

## 在另一台机器上继续运行

运行保存在启动它的那台机器的 TeamAI 数据目录里。要在别处接着运行，先发布它，再在另一台机器上继续。适用的情况：工具在运行中途用完了 token，把运行交给队友，或者 CI 里的运行失败了，你想在自己的机器上把它跑完。

```text
teamai workflow publish <run>     # 在有这个运行的机器上
teamai workflow resume <run>      # 在另一台机器上，位于同一个仓库的检出目录中
```

`publish` 把运行状态写到团队的 `teamai-reports` 分支，并让本安装实例成为该运行的所有者。先停止驱动，让没有步骤在执行：本机有该运行的本地驱动正在运行，或 skill 驱动正在本机执行它的某个步骤时，`publish` 返回 `driver_running`，不写入任何内容。skill 驱动执行提示词步骤的运行器会一直等到该步骤上报，并在其编码会话最后一次调用一小时后自行停止。发布时仍处于租约中的步骤会在另一台机器上重新运行。按 Ctrl-C 后，正在执行的步骤写下的内容会留在本机该步骤的工作树里，另一台机器仍然可以认领这个运行。之后你在运行仍在进行时把它接管回本机，认领会让本安装实例成为所有者，但 `resume` 会返回 `branch_diverged` 并指出那个工作树。把这些改动移到别处或删除，再执行 `resume`。在没有这个运行的机器上，`resume` 从 `teamai-reports` 取得它，让该安装实例成为所有者，并用本地驱动运行它。

另一台机器不会带上运行启动时的 `--tools`、`--auto-approve` 或 `--sandbox`：它们描述的是启动它的机器和人。在那里传入合适的参数：

```text
teamai workflow resume <run> --tools default=claude --sandbox     # 装有 claude、跑在容器里的 CI runner
```

已发布的运行只有所有者能继续。在另一个已有该运行的安装实例上，`resume` 和 `publish` 都返回 `not_owner`，带上所有者的用户名和安装实例 id。同一成员的两个安装实例显示相同的用户名，靠安装实例 id 区分。要接管这个运行，执行 `teamai workflow resume <run> --claim`。认领会替换本机的运行副本，并释放其他机器持有的租约。此后原所有者不能再发布或继续这个运行，除非它再认领回来：它的驱动在下一次租约或上报时以 `not_owner` 停止。

驱动在运行期间会持续把它驱动的运行写到 `teamai-reports`，最多每 20 分钟一次。所有者在最近一小时内写过、且没有人留给运行器接手的运行，所有者可能仍在执行某个步骤，所以接管会先询问：

```text
$ teamai workflow resume r6aa0e2c0927ff266 --claim
{"error":{"code":"owner_active","owner":{"id":"4c514375…","user":"alice"},"wroteAt":"2026-11-08T09:12:44.120Z","message":"Run r6aa0e2c0927ff266 is owned by alice (install 4c514375…), whose teamai wrote it to teamai-reports 7 minutes ago, so a driver there may be running one of its steps now, and taking it over would run that step twice. To hand it over, alice stops the driver on that machine and runs teamai workflow publish r6aa0e2c0927ff266, which offers it; or it can be taken over once nothing is written for 53 more minutes. If alice has stopped it, take it over now: teamai workflow resume r6aa0e2c0927ff266 --claim --confirmed"}}
```

alice 停止之后，`--claim --confirmed` 即可接管。从 agent 会话发出时，这个 `--confirmed` 只回答接管：`invoke: ask` 工作流的运行随后返回 `confirm_needed`，本人同意后，再用同一条带 `--confirmed` 的命令继续它。无人值守的运行（`TEAMAI_MODE=unattended` 或 `CI`）无论是否带 `--confirmed` 都会被拒绝。留给运行器接手的运行，或已经结束的运行，不询问直接接管。

要在编程会话中继续这个运行，由 agent 执行 `teamai workflow resume <run> --driver skill`，加 `--claim` 则从所有者那里接管。它以同样的方式认领运行，然后在会话的运行模式下用 skill 驱动运行它，选项与 skill 启动相同：`--parallel`、`--hitl` 或 `--auto-approve`，以及 `--no-judge`。不带这些选项时，一次只运行一个步骤，agent 在回答可选关卡前会先问你。在无人值守的运行中，它像 `--auto-approve` 那样回答可选关卡；运行到只有人能处理的步骤时，它[把运行交给人](#运行需要人参与时)，会话随之停止。`invoke: ask` 的工作流会在认领之前被拒绝（`unattended_denied`）。无人值守的运行中会拒绝 `--hitl person`（`invalid_arguments`）：没有人会回答。它的第一个回合在工作流有 prompt 步骤或由会话评审时提出会话宿主问题，并重新派发另一台机器持有租约的步骤。必须用本地驱动运行的工作流会以 `teamai workflow resume <run>` 交还给你。接管运行由你决定，所以 agent 执行这两条命令前都会先问你。

已发布的运行结束时，teamai 会发布它的结束状态，不带 `--sessions`。之后接手该运行的成员不会重新运行它的任何步骤。

无论[使用统计上报](reporting.md)是否开启，`publish` 都会写入运行状态：这是另一台机器继续运行所需的状态，不是使用统计上报。从未发布的运行留在本机。使用统计上报开启时，只有它的[运行记录](#运行记录)会进入 `teamai-reports`。

带 `session: continue` 或 `session.from` 的步骤在另一台机器上会开一个新的 agent 会话，除非发布时加上 `--sessions`。T3 或 Paseo 保持打开的对话留在这台机器上：交接会关闭它的位置。运行在机器之间来回交接时，每台继续过会话的机器都要在下一次认领前用 `--sessions` 发布，这样下一个步骤能拿到所有对话轮次。[发布和认领](workflow-advanced.md#发布和认领)说明发布的状态包含什么、每个错误及下一步怎么做，以及如何从 CI 发布。

### 把运行交给运行器

`publish` 还会把运行中的运行设为待接手。之后在同一个业务仓库（同一个 `origin`）的检出目录中，第一个执行的 `teamai workflow resume --next` 会认领并驱动它。你自己启动运行，让 CI 运行器把它跑完：

```console
$ teamai workflow start ship-issue --inputs '{"issue":42}'        # 不带 --driver：只创建运行，不运行任何步骤
{"data":{"run":"rba115c30f5a3b946","name":"ship-issue","status":"running","revision":1,"record":"published"}}
$ teamai workflow publish rba115c30f5a3b946
{"data":{"run":"rba115c30f5a3b946","publication":"published","stateRevision":1,"offered":true,"inFlight":[]}}
$ gh workflow run teamai-runner.yml                                # 唤醒运行器，或等它的定时触发
```

在运行器上（[作业](#从-ci-接手交出的运行)）：

```console
$ teamai workflow resume --next --auto-approve
✔ Claimed rba115c30f5a3b946 (ship-issue) from alice
⚠ Step "review" was approved by auto_approve.
{"data":{"done":{"run":"rba115c30f5a3b946","outcome":"succeeded","record":"published"},"cancelled":[]}}

$ teamai workflow resume --next --auto-approve
ℹ Left r482011be75fd0ad9 (release) offered for a person: only a person can answer the approval at ship
{"data":{"idle":{"offered":1}}}      # 剩下的那个运行需要人参与，所以仍待接手
```

不带运行 id 的 `teamai workflow resume` 列出这个检出目录可以继续的运行，以及每个运行要执行的命令。下面是运行器接手 `ship-issue` 之前 bob 机器上的输出，其中有一个等待人回答的 alice 的运行，还有一个 bob 认领的运行：

```console
$ teamai workflow resume
RUN                WORKFLOW        STATUS          OWNER                      WHERE
r482011be75fd0ad9  release         needs a person  alice (install 4c514375…)  offered on teamai-reports, only a person can answer the approval at ship: a person runs teamai workflow resume r482011be75fd0ad9 --claim
rba115c30f5a3b946  ship-issue      running         alice (install 4c514375…)  offered on teamai-reports: teamai workflow resume --next
r89c346a218d2f5e9  nightly-report  running         this install               local: teamai workflow resume r89c346a218d2f5e9
```

在 alice 的机器上，被 bob 接手的运行会显示它在谁手里：

```console
r89c346a218d2f5e9  nightly-report  claimed  bob (install 6c4853e2…)  claimed on teamai-reports since 2026-10-28T00:26:42.741Z: teamai workflow resume r89c346a218d2f5e9 --claim takes it back
```

运行器缺少运行所需的东西时，会让运行继续待接手，而不是把它跑失败。比如 alice 设为待接手的 `release-docs`，剩余步骤是一个提示词步骤和一个签名步骤：

```yaml
# workflows/release-docs.yaml
schemaVersion: v1alpha1
name: release-docs
description: Write the release notes, then sign the docs bundle.
steps:
  - id: notes
    prompt: Write the release notes for the latest tag into NOTES.md.
  - id: sign
    needs: [notes]
    requires: { env: [SIGNING_KEY] }
    command: ./scripts/sign-docs.sh
```

作业没有设置 `SIGNING_KEY`、也没有安装 `claude` 的运行器上，`--next` 两个运行都不接手，并说明原因。列表也是如此：

```console
$ teamai workflow resume --next --tools default=claude --auto-approve
ℹ Left r482011be75fd0ad9 (release) offered for a person: only a person can answer the approval at ship
⚠ Left r814cea92baadffac (release-docs) offered: sign requires env SIGNING_KEY, which has no value here: set SIGNING_KEY in the environment, or declare it in the team repo with teamai env add SIGNING_KEY --secret and give it a value with teamai env set SIGNING_KEY; the prompt step notes runs on claude, which is not on PATH here: install claude, or pass --tools default=<tool> for one that is
{"data":{"idle":{"offered":2}}}

$ teamai workflow resume --tools default=claude
RUN                WORKFLOW      STATUS           OWNER                      WHERE
r482011be75fd0ad9  release       needs a person   alice (install 4c514375…)  offered on teamai-reports, only a person can answer the approval at ship: a person runs teamai workflow resume r482011be75fd0ad9 --claim
r814cea92baadffac  release-docs  cannot run here  alice (install 4c514375…)  offered on teamai-reports, sign requires env SIGNING_KEY, which has no value here: set SIGNING_KEY in the environment, or declare it in the team repo with teamai env add SIGNING_KEY --secret and give it a value with teamai env set SIGNING_KEY; the prompt step notes runs on claude, which is not on PATH here: install claude, or pass --tools default=<tool> for one that is; then teamai workflow resume --next
```

像[该作业](#从-ci-接手交出的运行)那样，在作业的 `env` 中加上 `SIGNING_KEY` 并安装 `claude`，下一次 `--next` 就会接手它：

```console
$ teamai workflow resume --next --tools default=claude --auto-approve
ℹ Left r482011be75fd0ad9 (release) offered for a person: only a person can answer the approval at ship
✔ Claimed r814cea92baadffac (release-docs) from alice
{"data":{"done":{"run":"r814cea92baadffac","outcome":"succeeded","record":"published"},"cancelled":[]}}
```

剩下的步骤带 [`requires.labels`](workflow-advanced.md#要求和限制) 时，如果这台机器的 `workflows.labels` 没有列出每个标签，同样算作缺少：`render requires labels gpu, which workflows.labels on this machine does not declare: add them to workflows.labels on a machine that has them`。

VM 上的 cron 作业如果没有设置 `TEAMAI_MODE`，就是有人值守，但没有终端，没人能回答 `ship` 处的审批。这时 `--next` 同样把 `release` 留给人：

```console
$ teamai workflow resume --next --tools default=claude     # crontab，未设置 TEAMAI_MODE
ℹ Left r482011be75fd0ad9 (release) offered for a person: only a person can answer the approval at ship
{"data":{"idle":{"offered":1}}}
```

`--next` 如何处理每个待接手的运行：

| 待接手的运行 | 无人值守的 `--next`（CI，或 `TEAMAI_MODE=unattended`） | 有人值守的 `--next` |
|---|---|---|
| 剩余步骤都不需要人参与 | 接手 | 接手 |
| 剩余的某个步骤可能需要人参与（例如选择背后的 `pair`），但现在就绪的步骤都不需要 | 接手：列为 `may need a person at <step>`，运行到需要人的步骤时再交回 | 接手 |
| 现在就绪的某个步骤是必需审批、`interactive`，或 `--auto-approve` 无法回答的选择（例如运行器在那里把它交回） | 跳过：列为 `needs a person` | 在终端中接手；没有终端（如 cron）时跳过 |
| 剩余的某个步骤要求的 env 在本机没有值 | 跳过：列为 `cannot run here` | 跳过 |
| 剩余的某个提示词步骤在本机没有工具：`--tools`、`workflows.tools` 和你的 AI 工具都没有指定，或指定的工具不在 `PATH` 上 | 跳过：列为 `cannot run here` | 跳过 |
| 剩余的某个步骤需要沙箱（`requires: { isolation: sandbox, strict: true }`），而本机既没有传 `--sandbox` 也没有设置 `workflows.sandbox` | 跳过：列为 `cannot run here` | 跳过 |
| 你从本安装实例发布了它 | 跳过 | 跳过 |
| 它在另一个业务仓库中工作 | 跳过 | 跳过 |
| 另一个运行器刚刚抢先认领了它 | 接手下一个 | 接手下一个 |

任何认领都会撤下运行的待接手状态：`--next`、在没有该运行的机器上执行 `resume <run>`、`resume <run> --claim`，或驱动的 `"claim": true`。你在发布它的机器上自己执行 `resume <run>` 也会撤下；再次发布即可重新留给运行器接手。因此不会有两个运行器驱动同一个运行。本机有该运行的本地驱动正在运行时，`publish` 返回 `driver_running`。你自己调用 `next` 的驱动，请在发布前停止，因为运行器可能立即接手；它的下一次 `next` 返回 `run_offered`。Dashboard 的[工作流运行页](dashboard.md#工作流运行workflow-runs)显示同样的这些运行。[把运行留给运行器接手](workflow-advanced.md#把运行留给运行器接手)说明 agent 会话适用的规则和每个错误。

### 运行需要人参与时

只有人才能继续的运行会交给人，而不是失败。例如 CI 作业启动 `release`，其中 `ship` 步骤等待必需审批：

```yaml
# workflows/release.yaml
schemaVersion: v1alpha1
name: release
description: Build, then ship once a person approves.
steps:
  - id: build
    command: echo build
  - id: ship
    needs: [build]
    approve: { message: Ship it?, required: true }
    command: ./scripts/ship.sh
```

作业运行 `build`，到达 `ship` 后把运行以待接手状态发布到 `teamai-reports`，并以 0 退出：

```console
$ teamai workflow start release --driver local                 # 在 CI 中
ℹ Run r6aa0e2c0927ff266 started. If it stops before it ends, continue it here with: teamai workflow resume r6aa0e2c0927ff266, or hand it to another machine with: teamai workflow publish r6aa0e2c0927ff266
ℹ Step "ship" needs a person, so run r6aa0e2c0927ff266 is offered on teamai-reports. A person continues it with: teamai workflow resume r6aa0e2c0927ff266 --claim
{"data":{"handoff":{"run":"r6aa0e2c0927ff266","steps":["ship"],"resume":"teamai workflow resume r6aa0e2c0927ff266 --claim"}}}
```

接手待接手运行的运行器会跳过它，因为现在就绪的步骤需要人：

```console
$ teamai workflow resume --next --auto-approve                  # 运行器作业
ℹ Left r6aa0e2c0927ff266 (release) offered for a person: only a person can answer the approval at ship
{"data":{"idle":{"offered":1}}}
```

由人列出它，在终端中认领并回答：

```console
$ teamai workflow resume
RUN                WORKFLOW  STATUS          OWNER                   WHERE
r6aa0e2c0927ff266  release   needs a person  ci (install a2aa3589…)  offered on teamai-reports, only a person can answer the approval at ship: a person runs teamai workflow resume r6aa0e2c0927ff266 --claim
$ teamai workflow resume r6aa0e2c0927ff266 --claim
Step "ship": Ship it?
Options: yes, no
teamai workflow respond r6aa0e2c0927ff266 ship <option> --pass 1
Choice, followed by an optional note: yes Looks good
{"data":{"done":{"run":"r6aa0e2c0927ff266","outcome":"succeeded","record":"published"},"cancelled":[]}}
```

`interactive` 步骤，以及 `--auto-approve` 无法回答的选择，也按同样方式处理。运行器也会这样把运行交回，所以它会接手一个需要人的步骤可能永远不会运行的运行。下面的 `ship-issue` 中，只有人选了 `pair` 才会运行 `pair`，而 `--auto-approve` 选的是 `give-up`：

```yaml
  - id: stuck
    needs: [build]
    choose: { message: Stuck?, options: [give-up, pair], default: give-up }
  - id: pair
    needs: [stuck]
    if: steps.stuck.choice == 'pair'
    approve: { message: Pair on the failing test now?, required: true }
    command: ./scripts/open-pairing.sh
```

```console
$ teamai workflow resume
RUN                WORKFLOW    STATUS   OWNER                      WHERE
rddf318b1e199572e  ship-issue  running  alice (install ebee2326…)  offered on teamai-reports, may need a person at pair: teamai workflow resume --next
$ teamai workflow resume --next --auto-approve                  # 运行器作业
✔ Claimed rddf318b1e199572e (ship-issue) from alice
⚠ Step "stuck" chose "give-up" by auto_approve.
{"data":{"done":{"run":"rddf318b1e199572e","outcome":"succeeded","record":"published"},"cancelled":[]}}
```

无人值守地接手待接手运行的编程会话也以同样的方式交回运行。假设 alice 在 `build` 运行时发布了 `release`。会话认领它，运行 `build`，到 `ship` 时再次把运行设为待接手并释放它。它的 agent 报告 `person` 动作的 `message` 后停止，因为该回合没有 `then`：

```console
$ teamai workflow resume --next --driver skill                  # 无人值守的编程会话
✔ Claimed rbb036bfacd4cec62 (release) from alice
{"data":{"turn":{"run":"rbb036bfacd4cec62","status":"driving","actions":[],"running":[{"attempt":"ac15e3ddd","step":"build","phase":"running"}],…,"then":{"kind":"poll","run":"teamai workflow next rbb036bfacd4cec62 --driver skill --wait"}}}}
…
$ teamai workflow next rbb036bfacd4cec62 --driver skill
{"data":{"turn":{"run":"rbb036bfacd4cec62","status":"driving","actions":[{"kind":"person","why":"offered","steps":["ship"],"message":"Step \"ship\" needs a person, so run rbb036bfacd4cec62 is offered on teamai-reports. A person continues it with: teamai workflow resume rbb036bfacd4cec62 --claim","run":["teamai workflow resume rbb036bfacd4cec62 --claim"]}],…}}}
```

之后运行器会跳过它，由人认领，与上文相同。

运行无法发布为待接手时（例如对团队仓库没有推送权限、origin 无法访问，或检出目录没有 `origin`），该步骤和以前一样以 `hitl_required` 失败。消息会说明原因，运行留在那台机器上：在那里先运行 `teamai workflow retry <run> <step>`，再在终端中运行 `teamai workflow resume <run>`。TeamAI 不会通知任何人有运行在等待。请查看 `teamai workflow resume` 或 Dashboard。

## 运行记录

开启[使用统计上报](reporting.md)时，每次运行都会向团队的 `teamai-reports` 分支发布一条保护隐私的记录：开始时一次，结束时一次。关闭后不发布任何记录，返回中也不带 `record`。记录存放在 `workflows/runs/<run id>.json`，以 run id 为键，重试的发布会更新同一条记录而不是产生副本。

记录只包含：run id、工作流名、定义里有别名时的 `alias`、`sourceHash`、可选的 `teamRevision`、`origin`（团队的定义，或[默认工作流](#默认工作流)及发布它的 teamai 版本）、阶段（`start` 或 `end`）、驱动的 kind 以及用[驱动定义](workflow-advanced.md#驱动定义和步骤运行时)驱动的运行所用定义的名字（`driver.definition`）、运行启动时的模式（`runMode`）、状态、运行到达的 end（到达时才有）、未到达 end 就失败的运行的失败代码（仅限 teamai 设定的代码，如循环用完次数时的 `loop_exhausted`，或本地驱动找不到工具时的 `tool_unavailable`，不含失败消息）、开始和结束时间、`retainedUntil`（所有者保留运行留下内容的截止时间）、时长、逐步条目（step 路径如 `check.classify`、agent、tool、model、outcome、tokens，驱动在 `next` 上发送了时该 pass 的 `runMode`，以及该 pass 的产出（`outcomes`：它分支上的 commit 哈希、为它交付的拉取请求，以及 `teamai contribute` 在它的 attempt 中记录的经验 ID）——混合 agent 的运行会分别记录每步自己的字段；`tool` 仅在是本地驱动的工具之一时保留，`model` 是驱动报告的名称，仅在形如模型名时保留）、步骤汇总计数（succeeded、failed、skipped、cancelled）、累计已结算 attempt 数、运行交付的 pull request（`prs`）及其分支（`prBranches`）、[隔离运行](workflow-advanced.md#隔离运行)的 `isolated: true`，以及发布者用户名。`sourceHash` 标识实际运行的工作流和提示文件的精确字节。只有一个远端可达的团队提交同时保存父工作流和所有子工作流的这些精确字节时，才写入 `teamRevision`；本地或未推送的修改以及混合缓存版本都会省略它。每条条目都带 `pass` 编号，循环运行了多次的步骤每个 pass 各有一条条目。`for_each` 的项按该项自己运行的次数计 `pass`，所以前面某个 pass 的项较少时，项的 `pass` 可能比所属步骤的小。被取消步骤的条目 outcome 为 `cancelled`，被跳过的步骤没有 outcome。汇总计数按运行结束时的状态，每个步骤只计一次。从未开始的子工作流里的步骤不计入。提示词、命令文本、输入值、`env` 值、输出、diff、秘密值、本地工作区路径、会话 id 和主机名没有可落地的字段——记录由白名单构建，而不是从运行状态里过滤。

条目的 `agent` 是该 pass 实际运行时观察到的组合：步骤的 `agent:` 定义及工具如何拿到它（工具自己读取 agent 文件时为 `main`，指令拼接到提示词前时为 `prompt`）、工具及其版本、启动时请求的模型和 effort、工具报告的模型、检出最近一次 pull 的团队提交以及之后是否改过已下发的文件、项目提交、TeamAI 版本和驱动的 kind。没有观察到的值不写。`fingerprint` 对定义、工具、模型、effort 和团队提交做哈希，fingerprint 相同的两个 pass 记录下来的这些部分相同。模型或团队提交未知，或改过已下发的文件时，不写 `fingerprint`。没有任何观察的 pass，以及旧版 TeamAI 写的记录，只带定义的名称。步骤运行期间，如果该检出最近一次 pull 已完整下发到步骤启动的工具，该工具以及它在同一检出中启动的会话都会跳过会话开始时的 pull，步骤因此保持它记录的团队提交。

`prs` 列出运行交付的每个 pull request，无论是 TeamAI 开的还是驱动上报的，每个只列一次，按运行首次交付它们的顺序排列。步骤输出中的 URL 从不列入。和记录的其他部分一样，`prs` 遵循 usage-report 的退出设置，团队仓库公开时它也公开。没有 `prs` 的旧记录仍可读取。要查找开出某个 pull request 的运行，在团队仓库 `teamai-reports` 分支的检出中运行：

```text
jq -r 'select((.prs // []) | index("<url>")) | .run' workflows/runs/*.json
```

[benchmark 运行](benchmarks.md)还会写一条 benchmark 记录 `benchmarks/runs/<run id>.json`，套件改动后仍能重建对比。它的 `report` 步骤把记录写到本机上该运行的目录中，并在使用统计上报开启时像运行自己的记录一样发布它：先排队，发布失败时在下一次 `teamai pull` 时重试。它包含套件的名称和 `sourceHash`、重复次数、套件设置了 [trial 限制](benchmarks.md#trial-限制)时的 `limits`、基线团队修订、运行固定下来的每个评分器，及其评分标准的 `sourceHash`、`labels`（`value`、`score`）和 `passingScore`（`scorers`：套件的评分器，以及每个任务的 `teamai:correctness:<task>`）、每个任务的 id、起始提交、`sourceHash` 和 `baseline`、每个 arm 的名称、工具、团队（`pulled`、`none`、一个 ref 或 `without` 路径，以及它的修订）、运行工作流的 arm 的 `workflow`（名称和 `sourceHash`），以及它的模型别名在该修订上为它的工具解析出的模型和 effort 及其 `source`：`team`，或在 `benchmark run --member-aliases` 下为 `member`。`skillChanges` 列出每个 arm 新增、去掉或改变的团队 skill。每个计划的 trial 有一条条目：任务、arm、重复序号、顺序、trial 的步骤、它的 `result`、`verdicts`：它的每个评分器的结果，正确性评分器排在最前（见[谁判定一个 trial](benchmarks.md#谁判定一个-trial)）、check 无法运行时的 `failure: { cause }`、trial 限制结束了其 prompt 时的 `limit`、其驱动没有执行的 trial 限制 `unenforced`、prompt 的 `durationMs`（只计工具启动前后）、`tokens` 和 `cost`（`{ amount, unit }`），只按工具自己声明的写，工作流 arm 中有 prompt 未声明时各自带 `complete: false`，`used`：trial 加载的每个团队 skill（`loaded`，或者没加载它的 prompt 未被观察到时为 `unknown`），以及 `scoringCost`（`{ amount, unit, complete }`）：该 trial 每次评判者启动声明的成本，标签被拒绝或未保留的启动也计入；有启动未声明成本时 `complete: false`，所有启动都未声明成本时只有 `{ complete: false }`；没有启动评判者时不写。它还包含 `schemaVersion`，为 2（更早的 teamai 写下的版本 1 记录没有 `verdicts`，评分器也没有 `labels`；它仍会显示，运行只和同一版本的记录比较）、`run`、运行在其 `finally` 步骤之前的 `outcome`、`teamaiVersion`、`startedAt`、`finishedAt`、`username`，以及 `workflow`：运行的 `benchmark` 工作流（`name`、`origin` 和 `sourceHash`）。`baseline` 是在任何 trial 之前，任务的 check 在其起始提交的全新克隆上的结果：在那里失败（任务本应如此）为 `valid`，通过为 `invalid`，没能运行为 `could_not_run`，没有驱动运行它为 `not_run`，没有 check 的任务为 `not_needed`。只有 `valid` 任务的 trial 会运行。结果按 trial 的正确性标签为 `passed` 或 `failed`：check 失败时，或 check 在没有成功标准的任务上通过时，是它保存的标签，否则是评判者给出的标签。没有这个标签时为 `unscored`，比如评判失败或运行先结束；trial 没能完成或它的 check 无法运行时为 `error`；从未开始的 trial 为 `not_run`。套件的评分器在 `report` 运行之前评判每一个 trial，不管其 `samplingRate`。trial 结果从不成为运行的状态或步骤的 outcome，benchmark 运行也不计入任何工作流总量。

benchmark 运行在启动时冻结计划：运行期间修改套件并 pull，不会改变它运行的任何内容。驱动租用之前被取消的 trial 为 `not_run`，租用之后被取消的为 `error`。要只从 benchmark 记录算出每个 arm 的通过率（与表格打印的一致），在团队仓库 `teamai-reports` 分支的检出中运行：

```text
jq -r '. as $b | $b.arms[] | .name as $arm | [$b.trials[] | select(.arm == $arm)] | (map(select(.result == "passed")) | length) as $passed | "\($arm) \($passed / length * 100 | round)% (\($passed)/\(length))"' benchmarks/runs/<run id>.json
```

结束运行的操作在锁内排队保存结束记录，在释放锁后发布。运行再次结束时，重试仍更新同一记录路径。回答记录只发布 choice、channel 和 agent；备注、回答时间和回答驱动身份只保存在本地。发布失败时——没有远端、reports 锁被占用、push 被拒——记录会进入当前 scope 数据目录的本地队列，在下一次 `teamai pull` 时重试。此时 `start`、`next` 的返回会带 `record: pending` 而不是 `record: published`。运行本身不受影响：一台机器在运行开始后崩溃，该运行会以"已开始未结束"的状态保持可见。

Run id 是 `r` 加 16 位十六进制。此方案之前创建的运行用 8 位十六进制，仍然可以解析。

工作流总量（runs、succeeded、failed、累计时长）在发布时折入 reports 分支的 `stats/<username>.yaml`，由 `teamai digest` 展示。

## 在编程会话中运行

Claude Code、Codex 等编程会话可以替与它协作的人运行团队工作流。工作流文件中的 `invoke` 决定它能否这样做。它只限制 agent：

| `invoke` | agent 会话（任何驱动；`--driver skill` 始终算作 agent） | 本人的终端，本地驱动 | 没有 agent 会话的 CI，本地驱动 | 子工作流 |
|---|---|---|---|---|
| `allow` | 启动 | 启动 | 启动 | 启动 |
| `ask` | 本人同意后启动（先 describe，再 `--confirmed`）。无人值守时为 `denied`，带 `--confirmed` 也一样 | 启动 | 启动 | 启动 |
| `deny`（默认） | 拒绝 | 启动 | 启动 | 启动 |

`resume`、`next --takeover` 和驱动在 `next` 中的认领遵循同一规则。

`alias` 为工作流指定一个单独的词作为别名。生成的 skill、`teamai list workflows` 和仪表盘优先显示别名。`workflow start` 和步骤中的 `workflow:` 引用都优先匹配团队工作流的名称，其次匹配唯一的团队别名，最后查找内置工作流。多个工作流共用同一别名且没有工作流以它为名时，请改用工作流名称（`alias_conflict`）。

```console
$ teamai list workflows

=== REPO WORKFLOWS ===
  session-fix (session-change)  (team)
```

```yaml
schemaVersion: v1alpha1
name: session-change
description: Implement a requested task in a separate branch.
invoke: allow
alias: session-fix
inputs: { task: string }
steps:
  - id: implement
    workspace: new
    prompt: "Implement {{ inputs.task }}."
```

0.28.0 之前的 teamai 会丢弃设置了 `invoke` 或 `alias` 的工作流，所以成员和 CI 任务需要 0.28.0 或更高版本。`teamai review --branch` 会对每个新增这两个键之一的工作流给出警告。

设置了 agent 的会话变量（如 `CLAUDE_CODE_SESSION_ID`）的进程，就算在 agent 会话内运行。在这样的进程中，`workflow start` 启动 `deny` 工作流时返回 `invoke_denied`。消息会给出本人在自己终端运行的命令，以及让 agent 能启动该工作流的 `invoke` 设置。启动 `ask` 工作流时，没有 `--confirmed` 就返回 `confirm_needed`；会话在本人同意后加上它。在无人值守的运行中（`TEAMAI_MODE=unattended` 或 `CI`），即使带 `--confirmed` 也返回 `unattended_denied`，因为没有人能同意。这些规则对所有驱动都成立，不指定驱动时也一样。`CI` 不豁免任何东西：CI 任务能启动任何工作流，是因为它不设置会话变量。`workflow start --driver skill` 即使会话宿主没有设置这类变量也算 agent 发起，因为只有编码 agent 会驱动 skill 驱动。替你启动默认工作流的命令不受这些判断，因为会话请求的是命令：在 agent 会话中，`teamai recall maintenance --update-quality` 可以运行，而 `teamai workflow start teamai-draft-learning-updates` 返回 `invoke_denied`。`teamai score`、`teamai benchmark run` 和 `teamai self-improvement run` 与 `workflow start` 受同样的判断，在步骤内也一样：那里看 agent 的会话变量，不看 `TEAMAI_WORKFLOW_ATTEMPT`。

运行的步骤内不能启动或驱动另一次运行。步骤的进程带有 `TEAMAI_WORKFLOW_ATTEMPT`：本地驱动为它运行的命令和提示词步骤的工具设置它，skill 驱动为它的 runner 及其命令设置它，所有驱动都为 setup 设置它。设置了它时，每个会改变运行的 `workflow` 命令（`start`、`next`、`report`、`respond`、`retry`、`cancel`、`resume` 和 `publish`）都返回 `nested_workflow`，只有 skill 驱动的 runner 上报它自己的 attempt 除外。在 `.teamai/workflow-worktrees` 下的工作流 worktree 中，以及在 `teamai/<run>/...` 分支上的检出中，`start` 也返回 `nested_workflow`；作为工作流快捷方式的命令（如 `teamai recall maintenance --update-quality`）也一样，除非它在步骤内运行，那时它的运行是该步骤的一部分。其他命令在那里仍然可用，因为步骤的子 agent 从它的位置上报。要让另一个工作流成为运行的一部分，把它作为 `workflow` 步骤加入定义。

替你启动默认工作流的命令仍可作为步骤的命令运行。步骤的进程用本地驱动驱动它的运行（不管 `workflows.driver` 如何设置），该运行结束时步骤才结束：

- `teamai score`、`teamai benchmark run` 和 `teamai self-improvement run` 只有在本地驱动、skill 驱动或[集群](workflow-advanced.md#在其他成员的机器上运行步骤fleet)成员在自己机器上（而不是在[步骤运行时](workflow-advanced.md#驱动定义和步骤运行时)中）运行的 `command` 步骤进程里，才把它们的运行作为该步骤的一部分。在那里它们可以不带 `--driver` 或带 `--driver local` 运行，其他 `--driver` 返回 `nested_workflow`。在那里 `invoke` 仍会判断它们：agent 的会话变量到达步骤时（例如 skill 驱动在设置了它的会话中运行的步骤），teamai 自带的这些命令的工作流返回 `invoke_denied`。这只支持一层：它们启动的运行中，`command` 步骤再次运行其中任一命令时返回 `nested_workflow`。在步骤的其他进程中，例如提示词步骤的工具、setup、步骤运行时中的命令步骤，或你自己的驱动通过 `workflow next` 运行的命令步骤，它们返回 `nested_workflow`。
- 其他命令，例如 `teamai recall maintenance --update-quality`，在步骤的任何进程中都会运行自己的运行。

`command` 步骤的进程以这种方式启动并驱动的运行属于该步骤的 attempt，并随它一起结束。attempt 结束时（因为超时、`workflow cancel` 或步骤自身结束）若该运行仍在运行，teamai 会取消它，并停止它的步骤仍在运行的内容。它取消的每个步骤都会说明原因，例如 `Ended: step work of run r1a2b3c4d5e6f7a8b stopped (timeout)`。如果步骤的驱动是被强制终止的，该运行会在步骤超过它的 `timeout` 后结束，或在 `teamai workflow cancel` 取消该步骤所属的运行时结束。在步骤的其他进程中（例如提示词步骤的工具）由这类命令启动的运行不属于该步骤。对属于某个步骤的运行执行 `teamai workflow retry` 后，它会单独再次运行，不再属于该步骤。

```yaml
# workflows/weekly-quality.yaml in the team repo
schemaVersion: v1alpha1
name: weekly-quality
description: Draft updates of the entries the team recalls often but rarely adopts.
steps:
  - id: drafts
    command: teamai recall maintenance --update-quality
```

### 工作流 skill

`teamai pull` 为每个 `invoke: allow` 或 `ask` 的工作流写入一个 skill。会话通过它找到工作流：skill 带有工作流的描述和别名，并引导 agent 读取 `teamai skill get workflow`，即已安装 CLI 提供的指令。它不带任何步骤、提示词或命令。在 Claude Code 和 CodeBuddy 中，`allow` 工作流的 skill 会预先批准它的 `workflow start` 命令。用户级安装的 pull 会把这些 skill 写入你的主目录，所有会话都能看到。在没有同名可运行工作流的项目中，`workflow start` 会启动用户级安装的那个工作流，该运行属于用户级安装。

skill 以人们对工作流的称呼命名：

| 工作流 | Skill |
|---|---|
| `name: session-change`，`alias: session-fix` | `/workflow-session-fix` |
| `name: release-notes`，没有别名 | `/workflow-release-notes` |
| teamai 的[默认工作流](#默认工作流) `teamai-share-session` | `/teamai-share-session` |
| 你的 `workflows/teamai-share-session.yaml`，没有别名 | `/teamai-share-session` |
| 你的 `workflows/teamai-share-session.yaml`，带 `alias: wrap-up` | `/workflow-wrap-up` |

冲突的别名（`alias_conflict`）不指向任何工作流，所以在冲突解决之前，它的 skill 回到 `workflow-<name>`，默认工作流则回到它自己的名字，例如 `teamai-share-session`。

请修改工作流，而不是 skill。工作流变化时，pull 会重写未改动过的 skill；别名变化时重命名它；工作流被删除或改为 `deny` 时，pull 会删除它。被你编辑过的 skill 会保留，并给出警告。没有生成标记的同名团队或成员 skill 会取代它，`teamai doctor` 会列出这种情况。`teamai push` 从不发布生成的 skill。`push --skill` 拒绝生成的 skill，也拒绝 CLI 自有的 skill，如 `teamai`。在项目中，pull 会把生成的 skill 列入 `.git/info/exclude`。

self 模式下，工作流 worktree 中的团队文件是已提交的版本。会话要在 worktree 中运行某个工作流前，先提交该工作流，否则那里没有它的 skill。

### 会话做什么

agent 运行 `teamai workflow start --describe <name> --driver skill`。回复说明如何启动运行：直接启动、先问本人一个问题、在后台启动，或交给本地驱动。这个问题涵盖必填输入、可选输入的建议值、同时运行几个步骤、谁回答可选审批，以及是否评审。要覆盖输入的默认值，通过 `--inputs` 显式传入该输入。

在有人值守的会话中，如果运行的步骤都不需要 AI 工具（命令、关卡，以及步骤都不需要 AI 工具的工作流），它会在后台交给内置的 `host` 驱动：回复是 `ask.kind: background`，带有 `teamai workflow start <name> --driver host`，或者是通常的问题，其中的启动命令都用这个驱动。TeamAI 在本机运行每个步骤，所以 agent 不在任何步骤上花费回合。关卡以 `hitl_waiting` 返回，与[从 T3 线程启动](#从-t3-线程或-paseo-agent-启动)时一样：agent 会问你，用 `teamai workflow respond` 回答可选关卡，必需关卡则把命令交给你在自己的终端里运行。

TeamAI 从会话宿主设置的会话变量得知会话所用的工具。找不到时（例如 Oh My Pi 或 Qoder），且有步骤指定了模型或需要评分，describe 会要求提供工具，agent 就用 `--tools default=<tool>` 再次 describe。之后 teamai 打印的每条命令都会带上它。运行会记住这个工具：评分步骤由它评审；teamai 为该工具安装 agent 时，步骤的模型也按它解析。

启动后，每次回复都是一个 turn：agent 要做的 action、正在运行的步骤、上次调用以来发生的事，以及下一条要运行的命令。运行状态保存在 CLI 中，agent 在两次调用之间不需要记住任何东西。上下文压缩后或在新会话中，`teamai workflow next <run> --driver skill` 会打印当前 turn。如果另一个会话仍在驱动这次运行，它返回 `orchestrator_active`，由本人决定是否让本会话用 `--takeover` 接管。

- 命令步骤在 TeamAI 于本机启动的后台进程中运行。
- 提示词步骤交给会话启动的子 agent，附带任务说明和工作目录。子 agent 完成后自行上报。步骤有工作区时，TeamAI 会 commit 并 push 子 agent 的工作。
- `interactive` 步骤由会话的 agent 自己和本人一起完成，一次一个。
- 每次运行，agent 会说明一次它的会话宿主如何启动子 agent。会话宿主为每个子 agent 创建 worktree 时，TeamAI 检查并接管该 worktree。会话宿主不启动子 agent 时，agent 自己在检出中完成每个步骤，需要 worktree 的步骤则等本人在自己的终端运行。
- 会话告诉本人发生了什么，提出问题，并给出结果和 PR。

`teamai skill get workflow` 打印 agent 遵循的指令。`teamai workflow <command> --help` 列出所有选项。

skill 驱动声明 `env: "commands"`（见[要求和限制](workflow-advanced.md#要求和限制)）。命令步骤和 setup 像在本地驱动中一样获得各自的 `requires.env` 键。带 `requires.env` 的提示词步骤会等待，因为 TeamAI 只在自己启动的进程中限定团队 env。该驱动从不声明 `tokens`、`max_turns` 或 `network`，因为没有会话宿主会把子 agent 的 token 或轮次报告给 TeamAI；也从不声明 `unattended`，所以带 `permissions: unattended` 的提示词步骤会等待。处于 `budget` 下的无头提示词步骤会等待，所以运行级的 `budget` 会让该运行的所有无头提示词步骤等待。`max_turns` 和 `requires.network: false` 会列入 `unenforced`。worktree 不是 sandbox：`requires.isolation: sandbox` 也会列入 `unenforced`。

当一个因 env 或 budget 而等待的步骤，在同一次运行中较早步骤打开的工作区里工作时，describe 会把整个运行交给本地驱动，由本人在自己的终端启动。否则会话先运行它能运行的部分。只剩等待的步骤时，它把运行交给本人，由本人在自己的终端用 `teamai workflow resume <run>` 继续。本地驱动用本地配置中 `workflows.tools` 指定的、或 `--tools` 选择的无头工具运行提示词步骤。`TEAMAI_AI_TOOL`、`workflows.tools.default` 和两处 `ai.tool` 都没有指定工具时，会话给出的本地启动命令和 `resume` 命令会带上 `--tools default=<会话的工具>`。

### 从 T3 线程或 Paseo agent 启动

在有人值守的 T3 Code 线程（设置了 `T3CODE_THREAD_ID`）或 Paseo agent（`PASEO_AGENT_ID`，两者都设置时以它为准）中，describe 先检查需要 AI 工具的运行现在能否在该应用的驱动（`t3` 或 `paseo`）上启动。它以 `check` 模式询问驱动的运行时，所以没有运行时会登录、写入或启动任何东西。T3 根据保存的登录或 `t3` 命令回答，Paseo 列出其守护进程运行的工具，sandbox 运行时拒绝这次检查。能启动时，回复是 `ask.kind: background`，带 `teamai workflow start <name> --driver t3`（或 `--driver paseo`）。还有要问的内容时（`invoke: ask`、必需输入、可选关卡），回复是平常的问题，其中的启动命令使用该驱动。agent 在后台运行启动命令，并等待它结束。步骤显示在应用中。不能在那里启动时，describe 的回答与其他会话相同。

后台运行没有终端，任何关卡都不会替你决定。只有 `--auto-approve` 或 `workflows.auto_approve` 会自动回答可选关卡。其他内容都不再运行后，启动以 `hitl_waiting` 结束。它给出步骤、轮次、消息和选项、关卡是否必需、`respond` 命令，以及该驱动上的 `resume` 命令（`--driver t3` 或 `--driver paseo`）。agent 会问你。可选关卡由它用 `teamai workflow respond` 回答；必需关卡则把命令交给你，在应用的终端中运行。然后它在后台继续运行。从会话中用本地驱动的运行仍按原来的方式决定关卡。

agent 从不启动 `deny` 工作流。在有人值守的会话中，describe 回答 `ask.kind: local`，并给出由你运行的启动命令：在 T3 线程中，是在该线程的 T3 终端里运行 `teamai workflow start <name> --driver t3`；在 Paseo agent 中，是在本机的终端里运行 `teamai workflow start <name> --driver paseo`；在其他地方，是在你自己的终端里运行本地驱动的启动命令。无人值守的运行回答 `denied`。pull 不会为 `deny` 工作流写 skill，所以 agent 用 `teamai list workflows` 找到它。

### 有人值守与无人值守的运行

有人在场回答时，运行是有人值守的；在 CI 或云端 agent 中，运行是无人值守的。TeamAI 先看 `TEAMAI_MODE`（`attended` 或 `unattended`），再看 `CI`（已设置且不是 `0` 或 `false` 即为无人值守），都没有时按有人值守处理。`TEAMAI_MODE` 为其他值时，TeamAI 给出警告并忽略它。

在无人值守的运行中，describe 不提问。它给出推荐选项的启动命令，并带上 `--auto-approve`，由 agent 根据自己的任务填写 `{inputs}`。`invoke: ask` 的工作流或只有本地驱动能运行的路径会被拒绝（`denied`），并说明原因。含 `interactive` 步骤、必需审批或没有默认值的选择的工作流照常启动，describe 会说明运行到这些步骤时会交给人。

无论用哪种驱动，TeamAI 为步骤启动的每个进程（包括 setup）都会拿到这次运行的 `TEAMAI_MODE`。skill 驱动沿用启动时或 `resume --driver skill` 时解析出的模式；本地驱动在每次开始驱动时（`start` 或 `resume`）重新解析。

运行在 `startedBy` 中记录是谁启动了它：从 agent 会话中或通过 `--driver skill` 启动时为 `agent`；teamai 自己的自动启动（评分模块在每个 pass 之后启动的 `teamai-score` 运行，以及会话开始或 `teamai score --drain` 启动的 `teamai-finished-sessions` 运行），以及从 agent 会话或步骤中运行的、启动默认工作流的命令（如 `teamai recall maintenance --update-quality`），为 `cli`；否则为 `person`。发布的运行会保留它。

### 只有本人能给的回答

必需审批只交给本人。会话展示它，并把 `teamai workflow respond` 命令交给本人在自己的终端运行，或由本人在 [`teamai dashboard`](dashboard.md#工作流运行workflow-runs) 中回答。TeamAI 根据发送回答的进程判断是谁回答的。从 agent 会话内发出的回答都算 agent 的：`respond --driver skill`、带驱动身份的 `respond --json`，以及从该会话启动的 dashboard。必需审批会以 `agent_in_path` 拒绝这样的回答。这些变量是证据，不是证明：取消这些变量或打开终端的进程可以冒充本人。

可选审批和选择按本人在启动时选的方式回答。启动问题会说明每一个守着什么：它之前的命令、prompt 步骤、工作流或 end，或者等它的步骤；选择则说明它的选项和默认值。命令只显示第一行，超过 80 个字符的部分会截掉。例如：

```text
- Optional approval at contribute: before `teamai contribute --file "$FILE" --title "$TITLE" --namespace "$NS" --session-id…`.
- The recommended start lets this session's agent answer optional approvals and say why; "answer optional approvals automatically" answers each approval yes.
```

`--hitl person` 时，agent 问本人。`--hitl recommend` 时，agent 自己决定并说明理由。`--auto-approve` 时，TeamAI 对审批回答 yes，对选择取其默认值。

### 评审

当步骤列出[评分器](scorers.md)，且本机安装了会话所用工具的已验证受限评审器时，TeamAI 在后台评审每个被评分的 pass，会话把标签告诉本人。本机没有会话所用工具的已验证评审器时（例如 Cursor），每个 pass 的 teamai-score 运行中的评审步骤交给会话，会话在新的子 agent 中以 `best-effort` 隔离评审它。评分器要求 `verified` 的任务保持打开，留给其他 driver。它的会话宿主不能启动子 agent 时，若 TeamAI 能以受限方式运行会话所用工具且它在 PATH 上，TeamAI 在后台用该工具以 `best-effort` 评审，否则全部任务都保持打开。如果不想在本机评审这些步骤，本人选择不评审的启动选项（`--no-judge`）。负责编排的 agent 从不在自己的上下文中评审。

### 限制

- 在 Windows 上，后台 runner 被杀掉后，它启动的命令会一直运行到结束。TeamAI 不会停止它。
- 提示词步骤的 `timeout` 在会话下一次调用 `next` 或轮询时才被发现，而不是在超时的那一刻。

## 默认工作流

teamai 自带一些工作流，团队不用自己编写就能使用：

| 工作流 | 作用 | 它的 skill 何时出现 |
|---|---|---|
| `teamai-share-learnings` | 把会话学到的东西分享为团队经验（一条或多条），然后运行 `teamai-share-session` | [recall](knowledge.md) 开启且来源可写时，因为它的第一步运行 `teamai skill get share`；团队的同名副本也一样 |
| `teamai-share-session` | 发布会话的转录（已脱敏），并用团队的评分器给它评分 | 始终 |
| `teamai-share-learnings-from-sessions` | 逐个询问本机在 `within` 时间内结束的各工具会话，然后对本人选中的每个会话运行 `teamai-share-learnings`，`publish: false`。输入：`within`（默认 `7d`） | `teamai-share-learnings` 有 skill 时才有，因为它运行 `teamai-share-learnings`：`invoke: ask`，本人同意后 agent 才启动它 |
| `teamai-score` | 用团队的[评分器](scorers.md#teamai-score-工作流)给一个工作流 pass 或会话打标签。由 [`teamai score`](scorers.md#按需评分) 和 `teamai-share-session` 启动 | 从不：`invoke: deny`，任何 agent 会话都不能启动它 |
| `teamai-try-scorer` | 通过 `store: false` 的 `teamai-score`，用评分器文件评判一个会话和只含其第一条提示的会话，不保存任何标签。由 [`teamai score --scorer <file>`](scorers.md#试用评分器文件) 启动。私有 | 从不：`invoke: deny` |
| `teamai-new-scorer` | 与用户一起编写评分器，用 `teamai-try-scorer` 试用，再从[团队工作区](#团队工作区)把 `scorers/<name>.md` 作为拉取请求提交给团队。输入：`session`、`source` | 始终：`invoke: ask`，agent 在用户同意后启动它 |
| `teamai-draft-learning-updates` | 为团队经常召回却很少采用的每个 doc、rule 和 skill 起草更新，写成它旁边的 `<entry>.draft.md`，由 [`teamai recall maintenance --update-quality`](knowledge.md#知识库维护) 启动。输入：`knowledge_root`，存放这些条目的 checkout，草稿写在其中。它的 `params.yaml` 决定起草哪些条目。私有 | 从不按名称启动：`invoke: deny`。该命令在 agent 会话中也能运行它 |
| `teamai-promote-learning` | 把一条经验晋升为 skill、rule 或 doc：AI 选择类别（`--category` 给出时除外）并改写经验，结果推送到评审分支，并附带说明类别和理由的拉取请求，由 [`teamai recall promote <learning-id>`](knowledge.md#知识库维护) 启动。输入：`learning`、`category`（`''` 表示由 AI 选择）。它的 `params.yaml` 决定接受哪些经验。私有 | 始终：`invoke: ask`，agent 在用户同意后启动它 |
| `teamai-codebase-deep-enrich` | 为项目的组件写设计文档（一次五个，除非它的 `params.yaml` 设置了 `concurrency`），然后写架构总览和图谱文档；设了 `publish` 时，把它们提交并推送到存放 `wiki_root` 的团队仓库，由 [`teamai codebase --deep-enrich`](knowledge.md#代码知识图谱) 启动。输入：`wiki_root`、`project`、`max_modules`（`0` 表示全部）、`concurrency`、`publish`（默认 `false`）。私有 | 从不按名称启动：`invoke: deny`。该命令在 agent 会话中也能运行它 |
| `teamai-codebase-enrich` | 询问刚提取的代码库每个模块做什么、整体属于哪个业务域，并在它的 evidence 旁写入 `_manifest.json` 和 `_domains.json`。输入：`wiki_root`、`project`。私有 | 从不：`invoke: deny` |
| `teamai-import-from-repo` | 把仓库或本地 checkout 导入 teamwiki：逐个提取，对它运行 `teamai-codebase-enrich` 和 `teamai-codebase-deep-enrich`，发布它，最后只重建并发布一次索引，由 [`teamai import --dir`、`--from-repo`、`--from-repo-list` 和 `--from-org`](knowledge.md#代码知识图谱) 启动。输入：`wiki_root`、`mode`、`items`、`settings`、`skipped`、`concurrency`。私有 | 从不按名称启动：`invoke: deny`。该命令在 agent 会话中也能运行它 |
| `teamai-import-rules` | 导入本机每个 AI 工具规则目录里的规则：对它们运行 `teamai-import-learnings`，然后提交并推送写出的文件，由 [`teamai import --from-tools`](knowledge.md#导入规则和-iwiki-页面) 启动。输入：`dir`、`by_type`、`all`。私有 | 从不按名称启动：`invoke: deny`。该命令在 agent 会话中也能运行它 |
| `teamai-import-from-iwiki` | 导入 iWiki 空间或页面：对页面运行 `teamai-import-learnings`，发布写出的文件；`dual` 时再请 AI 生成 `docs/team-codebase/external-knowledge.md` 的业务接口、外部知识源和术语表章节，由 [`teamai import --from-iwiki`](knowledge.md#导入规则和-iwiki-页面) 启动。输入：`source`、`dir`、`by_type`、`all`、`dual`、`sections_dir`、`review_dir`、`require_review`。私有 | 从不按名称启动：`invoke: deny`。该命令在 agent 会话中也能运行它 |
| `teamai-ci-extract-mr` | 通过 `teamai-import-from-mr` 为一个已合入的 MR 或 PR 起草 learning，然后评论到 MR 上、写进团队仓库的 `learnings/` 并更新合入后 checkout 的 teamwiki，或两者都做，由 [`teamai ci extract-mr`](knowledge.md#ci-集成) 启动，不需要 `teamai init`。输入：`url`、`mode`、`team_repo`、`comment_marker`、`individual_comments`、`output`、`discussions`、`language`、`dry_run`。私有 | 从不按名称启动：`invoke: deny`。该命令在 agent 会话中也能运行它 |
| `teamai-import-from-mr` | 把已合入的 MR 或 PR 提炼为经验：你的 AI 工具为每个 MR 起草一条，由用户逐条接受、编辑或跳过，接受的经验按 `teamai contribute` 的方式发布，并更新每个仓库的 teamwiki，由 [`teamai import --from-mr`](knowledge.md#代码知识图谱) 启动。MR 提示会推荐它。输入：`mrs`、`all`、`publish`、`dir`、`output`、`discussions`、`language`。私有 | 始终：`invoke: ask`，agent 在用户同意后启动它 |
| `teamai-import-learnings` | 把文件分为 rule、doc 或 learning（一次三个），跳过个人内容，逐条请人 accept、edit 或 skip，再把接受的条目按类型写出。它既不提交也不推送。输入：`candidates`、`dir`、`by_type`、`all`。私有 | 从不：`invoke: deny` |
| `teamai-benchmark` | 通过 `teamai benchmark run` 运行 [benchmark suite](benchmarks.md#benchmark-工作流) | 始终 |
| `teamai-self-improvement` | 根据评分器反复判定的失败修改团队资源，每个失败加一个回归任务，作为一个由下次运行更新的拉取请求，通过 [`teamai self-improvement run`](self-improvement.md) 运行。输入：`scorer`、`suite` | 始终 |
| `teamai-session-to-task` | 把会话完成的工作（如修 bug 或加功能）变成 [benchmark 任务](benchmarks.md#把会话变成任务)，从[团队工作区](#团队工作区)作为拉取请求提议给团队。输入：`session`、`source`、`suite`、`start`、`solution`，以及队友推送的会话所用的 `team_session` 和 `author`（默认为空） | 始终 |
| `teamai-sessions-to-tasks` | [从过去的会话构建套件](benchmarks.md#从过去的会话构建套件)：列出套件可以从中取任务的已结束会话，由 AI 按大小挑出有代表性的会话，再对每个选中的会话逐个运行 `teamai-session-to-task`。输入：`suite`、`count`、`sizes`（默认 `S=40,3 M=200,10 L=800,30`） | 始终：`invoke: ask`，本人同意后 agent 才启动它 |

大多数默认工作流是一个文件，即已安装包中的 `workflows/<name>.yaml`。有三个是[工作流文件夹](#工作流文件夹)，把要问 AI 工具的内容放在各自的文件里，并带一个说明输入、输出和相关设置的 `README.md`：

```
workflows/teamai-import-from-mr/          WORKFLOW.yaml  draft.en.md  draft.zh.md  README.md
workflows/teamai-codebase-deep-enrich/    WORKFLOW.yaml  component.md  architecture.md  scenarios.md  README.md
workflows/teamai-import-from-repo/        WORKFLOW.yaml  narrative.md  README.md
```

启动默认工作流的命令（如 `teamai recall promote <id>`）输出的内容和以前一样。只有在运行结束前停下（如按 Ctrl-C）时，它才会说出这次运行：

```text
ℹ Run r706cf485d20bb53e is still open. Continue it here with: teamai workflow resume r706cf485d20bb53e, or hand it to another machine with: teamai workflow publish r706cf485d20bb53e
```

团队写一个同名文件就会取代默认工作流：

```console
$ teamai list workflows

=== REPO WORKFLOWS ===
  release-notes  (team)
  teamai-share-learnings  (default)
  teamai-share-session  (default)

# 团队推送带 alias: wrap-up 的 workflows/teamai-share-session.yaml、你运行 teamai pull 之后
$ teamai list workflows

=== REPO WORKFLOWS ===
  release-notes  (team)
  teamai-share-learnings  (default)
  wrap-up (teamai-share-session)  (team)
```

同一个名字取第一个可运行的版本：项目的团队文件，其次用户级安装的团队文件，最后是 teamai 的默认工作流。项目从不运行用户作用域的 `teamai-score`（[原因](scorers.md#为团队替换它)）。别名是某个默认工作流名称的团队工作流也会取代它。默认工作流来自已安装的 teamai，从不写入团队仓库或工作流缓存；它和 `invoke` 相同的团队工作流一样会生成[工作流 skill](#工作流-skill)。团队文件没有可运行版本时，默认工作流继续生效，pull 会说明：

```text
⚠ [workflows] workflows/teamai-share-session.yaml has no runnable version, so teamai's default teamai-share-session stays in effect
```

例外是你接收的两个命名空间都定义了的名字：它没有可运行版本，启动它会以 `workflow_namespace_conflict` 拒绝，并指出两个文件。

`teamai-share-learnings` 用它的五个输入运行 `teamai-share-session`，所以团队的 `teamai-share-session`（或别名为 `teamai-share-session` 的团队工作流）要声明同样的五个输入，类型也相同，用不到的也要声明：

```yaml
schemaVersion: v1alpha1
name: teamai-share-session
alias: wrap-up
description: Publish this session our way.
invoke: ask
inputs: { session: string, source: string, publish: boolean, scorers: [string], demand: auto | named }
steps:
  - id: archive
    command: ./scripts/archive-session.sh "$SESSION"
    env: { SESSION: "{{ inputs.session }}" }
```

输入不同时（例如只有 `session` 和 `source`），或某个输入类型不同时（例如 `publish: string`），pull 对每个输入警告一次，不写 `teamai-share-learnings` skill，`teamai-share-learnings` 在分享任何经验之前就以 `invalid_inputs` 拒绝启动，摩擦提醒回到 `teamai skill get share`：

```text
# 只有 session 和 source
⚠ [workflows] teamai's default teamai-share-learnings cannot start: step "share-session" with.publish is not an input workflow "teamai-share-session" declares
# publish: string
⚠ [workflows] teamai's default teamai-share-learnings cannot start: step "share-session" passes publish, which workflow "teamai-share-session" declares as another type than teamai's default teamai-share-session
```

枚举值的顺序不限：`demand: named | auto` 与 `auto | named` 是同一类型。

保留这五个输入，或者同时替换 `teamai-share-learnings`。

把 `teamai-share-session` 作为步骤运行的团队工作流要传 `demand`：本人或 agent 点名要评这个会话时传 `named`，每个评分器都评它；`teamai-finished-sessions` 传 `auto`，按抽样评。没传的，pull 拒绝：

```text
⚠ [workflows] workflows/wrap-up.yaml:8: field "steps[0].with": step "share" with does not pass input "demand", which workflow "teamai-share-session" declares as auto | named
```

`workflow start --describe` 用 `source`（`team` 或 `default`）说明启动的是哪一个。运行把它作为 `origin` 保存在状态和[运行记录](#运行记录)中：`{"source":"team"}` 与 `teamRevision` 并列，或 `{"source":"default","teamaiVersion":"0.29.0"}`。[仪表盘](dashboard.md#工作流运行workflow-runs)显示 `团队 7a6134a25e74` 或 `teamai 默认 0.29.0`。默认工作流的运行只能在 teamai 自带同一文件的机器上继续；否则以 `definition_mismatch` 拒绝，并说明两个版本。

### teamai-share-learnings 和 teamai-share-session

`teamai-share-learnings` 和本人一起收尾一个编程会话。[摩擦提醒](knowledge.md#贡献知识)会提供它，本人也可以随时让 agent 运行它（“结束这个会话”“分享我们学到的东西”）。`teamai-share-session` 是它的最后一步；本人只想发布或评分时（“发布这个会话”“用 style 给它评分”），它也可以单独运行。

```text
teamai-share-learnings
inputs: { session: string, source: string, publish: boolean, scorers: [string] }

learning         interactive：会话的 agent 和本人一起运行 `teamai skill get share`
                 → { learnings: [{ title, file, namespace }, …] }，没什么可分享时为 []
└─ approve       有一条或更多经验时运行。可选审批：Share these N learnings with the team? [每条的标题、文件和命名空间]
   └─ contribute 每条经验一次 → teamai contribute --file … --title … --namespace … --session-id <session>
share-session    用相同输入和 demand: named 运行 teamai-share-session：
  publish        只在 publish: true 时运行
                 → teamai session push --scrub --session <session> --source <source>
  score          scorers 不为空时运行 → 对该会话运行 teamai-score，最多 30 分钟
                 （timeout: 30m，continue_on_failure: true）
```

`learning` 和 `share-session` 互不等待。`scorers: []` 时不运行任何评审。每次 `teamai contribute` 都把它的经验记为该会话的产出，所以分享了三条经验的会话在仪表盘上三条都会显示。定义文件是已安装包中的 `workflows/teamai-share-learnings.yaml` 和 `workflows/teamai-share-session.yaml`。

agent 运行 describe，它为调用它的会话给每个输入提议一个 `value` 和一个 `why`，两个工作流相同。下面是在 Claude Code 会话中、团队使用默认策略时一次真实运行的输入：

| 输入 | 提议值 | `why` |
|---|---|---|
| `session` | `"7c1e5a2b-…"` | The session to share: this one. |
| `source` | `"claude-code"` | This session's tool, as teamai session list names it. |
| `publish` | `true` | Archive this session's transcript, scrubbed, for the team. Proposed because the attended publish policy (the default) is ask. It publishes once the run starts, with no other approval. Set it false to skip publishing. |
| `scorers` | `[]` | Scorers that judge this session now. None proposed: the attended scoring policy (the default) is off. Name any scorer to judge with it. |
| `demand` | `"named"` | This session asks to be judged, so every scorer named judges it, sampled or not, and it counts toward daily_limit. auto samples it, as teamai-finished-sessions does. |

带 `--confirmed` 启动运行的 agent 可以替本人保留 `publish: true`，teamai 无法核实本人是否选过。

提议值取决于团队的[发布策略](sharing.md#会话)和[评分策略](scorers.md#已结束的会话)，以及这台机器：

| 输入 | 情况 | 提议值 |
|---|---|---|
| `publish` | 有人值守的发布策略为 `ask`（默认） | `true` |
| | `off`；或 `auto`，会话空闲达到 `teamai-finished-sessions` 的 `idle`（团队未修改时为 6 小时）后反正会发布 | `false` |
| `scorers` | 有人值守的评分策略为 `ask` | 设置了 `sessions: true` 且抽样选中该会话的评分器，与 `auto` 下 `teamai-finished-sessions` 选中的相同 |
| | `off` 或 `auto` | `[]` |
| `publish`、`scorers` | teamai 不读取其会话的工具 | `false`、`[]` |
| `session`、`source` | describe 找不到 agent 会话 | 不提议：由本人给出 |

启动前，本人可以保留、修改或清空每个值。几个例子：

```text
# 一次很长的调试会话结束，摩擦提醒触发。Claude Code，默认策略
agent   proposes teamai-share-learnings {"session":"7c1e…","source":"claude-code","publish":true,"scorers":[]}
person  go ahead
agent   learning   → two learnings the person picked:
                     "Delay the payments readiness probe until the cache warms"   (namespace payments)
                     "kubectl rollout status hides the failing init container"   (shared root)
        approve    → answers yes (recommended start)
        contribute[0], contribute[1] → two files on teamai-learnings, both outcomes of session 7c1e…
        share-session.publish → publishes, as the person kept publish: true at the start
                   → session pushed, scrubbed, to teamai-reports. Run succeeded.

# 没什么可分享，只归档转录
person  nothing to share, just archive it
agent   starts teamai-share-session {…,"publish":true,"scorers":[]}  → publishes; no learning step at all

# 机器上只有 Cursor，加一个抽样没选中的评分器
person  score this session with style
agent   proposes teamai-share-session {"session":"7c1e…","source":"cursor","publish":false,"scorers":[]}
person  add style
agent   starts with "scorers":["style"] → score: a fresh subagent judges style, best-effort

# 团队关闭了 recall
pull    writes /teamai-share-session only: teamai-share-learnings would send the agent to a share skill that says no
person  close this session
agent   proposes teamai-share-session: publish and score, no learnings
```

谁回答每个审批：

| 审批 | 由谁回答 |
|---|---|
| `approve`（可选） | 推荐启动（`--hitl recommend`）下由 agent 回答；选“ask me at optional approvals”（`--hitl person`）时由本人回答；选“answer optional approvals automatically”（`--auto-approve`）时回答 yes |

无人值守的会话从不提供这两个默认工作流，无人值守的 describe 也会拒绝它们：`invoke: ask` 需要有人在场。

### teamai-share-learnings-from-sessions

让 agent 分享之前会话学到的东西（“分享这周会话里的经验”），其他工具的会话也可以。agent 启动 `teamai-share-learnings-from-sessions`。它唯一的输入 `within` 决定往回看多久：默认 `7d`，本人要求更长时再加大（“分享这个月会话里的经验”会以 `{"within":"30d"}` 启动）：

```text
teamai-share-learnings-from-sessions {"within":"7d"}
sessions   teamai session list --finished --all --within 7d --json
           → 本机最近 7 天内结束、尚未贡献过经验的各工具会话
pick       每个会话一次。可选选择：share 或 skip，显示来源、最后活动时间和第一条 prompt
share      每个选中的会话一次，逐个进行 → 运行 teamai-share-learnings，
           { session, source, publish: false, scorers: [] }
```

agent 用 [`teamai session show`](dashboard.md#读取已结束的会话) 读取每个选中的会话，和你一起分享其中的经验；`publish: false` 和 `scorers: []` 不归档也不评审。下面是在 Claude Code 会话里的一次运行，本人跳过了一个 Claude Code 会话，分享了一个 Hermes 会话：

```text
pick[0].ask  claude-code session 7c1e5a2b-…-00000000c001, last active 2026-11-05T05:57:02.000Z
             First prompt: Rename the config loader; the deploy key is <REDACTED:anthropic>     → skip
pick[1].ask  hermes session 20261104_091523_c1c2c3d4, last active 2026-11-05T05:57:02.000Z
             First prompt: Why does the pod restart before it is ready                         → share
share[0].learning                   for the hermes session 20261104_091523_c1c2c3d4
share[0].contribute[0]              learnings/delay-the-readiness-probe-until-the-cache-is-warm-2026-11-05-ca2qmf.md
share[0].share-session.publish      skipped
```

因为已经从 Hermes 会话贡献了经验，下一次 `session list --finished --all` 不再列出它。文件是安装包里的 `workflows/teamai-share-learnings-from-sessions.yaml`。

### teamai-session-to-task

`teamai-session-to-task` 把会话完成的工作（修 bug、加功能或重构）留作 benchmark 任务。由人向 agent 提出（“把这个修复变成 benchmark 任务”“把这个功能留作 benchmark 任务”）；没有任何东西会主动提供它。

```text
teamai-session-to-task {"session":"7c1e…","source":"claude-code","suite":"benchmarks/fix-auth","start":"3f2c9a7…","solution":"9a1d4e7…"}
├─ draft     interactive, worked by this session with the person. Returns {verdict: draft | skip, file, id}
├─ check     only on verdict draft. Fails on an id that is no task file name, or a suite that is no suite directory
└─ propose   Optional approval: Propose benchmarks/fix-auth/tasks/<id>.yaml to the team as a pull request?
             in the team workspace, on teamai/session-to-task/benchmarks/fix-auth/<id>, with deliver: pr
             mkdir -p "$(dirname "$TASK_PATH")" && cp "$FILE" "$TASK_PATH"
```

describe 为调用它的会话提议每个输入并附 `why`：会话第一次启动时记录的提交、作为完成任务的提交（`solution`）的 `HEAD`，以及 `repo` 是 checkout `origin` 的那唯一一个套件。规则和它起草的任务文件见 [Benchmarks](benchmarks.md#describe-提议什么)。文件是已安装包中的 `workflows/teamai-session-to-task.yaml`。

### 覆盖默认工作流

从包里自带的文件开始，修改、推送，再 pull：

```bash
cp "$(npm root -g)/teamai-cli/workflows/teamai-share-learnings.yaml" workflows/teamai-share-learnings.yaml
```

有六个默认工作流是文件夹，在包中位于 `workflows/<name>/WORKFLOW.yaml`，早期版本是 `workflows/<name>.yaml`：`teamai-import-from-mr`、`teamai-codebase-deep-enrich`、`teamai-import-from-repo`、`teamai-promote-learning`、`teamai-draft-learning-updates` 和 `teamai-finished-sessions`。团队已有的 `workflows/<name>.yaml` 仍会替换默认工作流。

文件夹形式的默认工作流，用同名文件夹修改。里面只放你要改的文件；其他文件（包括 `WORKFLOW.yaml`）仍用 teamai 的，并继续获得 teamai 的更新。比如想让英文的 MR learning 写出评审留下的未决问题，先复制它的提示词：

```bash
mkdir -p workflows/teamai-import-from-mr
cp "$(npm root -g)/teamai-cli/workflows/teamai-import-from-mr/"draft.*.md workflows/teamai-import-from-mr/
```

你写的文件会替换它的所有语言版本，而这个工作流按名字读取 `draft.zh.md`，所以两个都要保留。在英文提示词 `workflows/teamai-import-from-mr/draft.en.md` 中加一节：

```diff
 ## Lessons
 - lesson 1
 - lesson 2
+
+## Open questions
+- what the review threads left unresolved (or "none")
```

然后推送并 pull：

```bash
git add workflows/teamai-import-from-mr && git commit -m "MR learnings name open questions" && git push
teamai pull
```

pull 检查你的文件和 teamai 的文件合起来的文件夹。teamai 文件夹里没有的文件不替换任何东西：pull 会警告、点出文件名并忽略它，除非你的文件夹有自己的 `WORKFLOW.yaml`，可以引用它。这种文件夹的运行会记录团队 commit 和提供其余文件的 teamai 版本，所以 teamai 版本不同的机器不能接着运行它。`workflows/teamai-import-from-mr.yaml` 文件会整体替换这个文件夹。

对名字和类型与默认工作流相同的输入，describe 仍然提议值；其他输入留给本人填写：

| 你的 `workflows/teamai-share-learnings.yaml` | describe 提议 |
|---|---|
| 四个输入不变，步骤或提示词不同 | 全部四个 |
| 新增 `ticket: string` | 那四个；`ticket` 由本人给出 |
| 只保留 `session` 和 `source` | 这两个 |
| 把 `session` 改名为 `sessionId`，或把 `scorers` 改为 `string` | 除它之外的全部 |
| 设置 `invoke: deny` | 不提议：摩擦提醒恢复为 `teamai skill get share` |

在会话处理的工单上为每条分享的经验留言：保留默认工作流，加一个输入，

```yaml
inputs: { session: string, source: string, publish: boolean, scorers: [string], ticket: string }
```

再在 `contribute` 之后加一个步骤：

```yaml
  - id: link
    needs: [learning, contribute]
    if: steps.contribute.outcome == 'success'
    for_each: steps.learning.outputs.learnings
    command: 'gh issue comment "$TICKET" --body "Shared as a team learning: $TITLE"'
    env: { TICKET: "{{ inputs.ticket }}", TITLE: "{{ item.title }}" }
```

本人什么都不分享或回答 no 时，`link` 和 `contribute` 一起被跳过。命令里含有 `: ` 时要加引号，否则 YAML 会把它读成映射，pull 会保留默认工作流。

给团队的版本起一个大家已经在用的名字。有了别名，它的 skill 以别名命名，`teamai list workflows` 也先显示别名：

```yaml
schemaVersion: v1alpha1
name: teamai-share-learnings
alias: wrap-up
description: Share what this session taught, then publish it. Use when the person asks to wrap up or close the session.
invoke: ask
# … 默认工作流的输入和步骤
```

```console
$ teamai list workflows
  wrap-up (teamai-share-learnings)  (team)
```

会话现在找到的是 `/workflow-wrap-up`，而不是 `/teamai-share-learnings`。

只分享经验，每次都由本人批准，从不发布或评分：

```yaml
schemaVersion: v1alpha1
name: teamai-share-learnings
description: Share what this session taught as team learnings, once the person approves them. Use when the person asks to close the session or share what it taught.
invoke: ask
inputs: { session: string, source: string }
steps:
  - id: learning
    interactive: true
    prompt: "Run `teamai skill get share` and follow it with the person for the {{ inputs.source }} session {{ inputs.session }}. Write each learning the person wants to share to its own file outside the repository, and return them as learnings, each with its path, its title, and its learnings namespace (an empty string for the shared root). If the person finds nothing worth sharing, return an empty list."
    output: { learnings: [{ title: string, file: string, namespace: string }] }
  - id: approve
    needs: [learning]
    if: length(steps.learning.outputs.learnings) > 0
    approve: { message: "Share these {{ length(steps.learning.outputs.learnings) }} learnings with the team? {{ steps.learning.outputs.learnings }}", required: true }
  - id: contribute
    needs: [learning, approve]
    if: steps.approve.outcome == 'success'
    for_each: steps.learning.outputs.learnings
    command: teamai contribute --file "$FILE" --title "$TITLE" --namespace "$NS" --session-id "$SESSION"
    env: { FILE: "{{ item.file }}", TITLE: "{{ item.title }}", NS: "{{ item.namespace }}", SESSION: "{{ inputs.session }}" }
```
