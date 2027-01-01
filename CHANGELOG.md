# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

## [Unreleased]

- GitHub and TGit repository URL parsing accepts `ssh://[user@]github.com[:port]/owner/repo(.git)` and `ssh://[user@]git.woa.com[:port]/group[/subgroup]/repo(.git)` inputs (omitting any SSH port from the resolved HTTPS clone URL), and rejects URLs with a query or fragment instead of reading it as part of the repository name.
- Stop `teamai init` from replacing a present, invalid `teamai.yaml` with the default team skeleton. Empty or missing config files still follow the existing initialization path, and refusal cleanup preserves pre-existing project data ([#1881](https://github.com/Tencent/teamai-cli/issues/1881)).
- Use `teamai uninstall --keep-shared-hooks` from a workspace if a pre-partition install (with its own `.teamai/config.yaml`) still needs the machine-wide hooks. Such installs are not registered in the partition directory, so uninstall cannot discover them automatically ([#1825](https://github.com/Tencent/teamai-cli/issues/1825)).

### ✨ Features

- Teams can require an effective role for selected skill namespaces with `sharing.skills.roleRequiredNamespaces`. Tags and projects cannot bypass the condition, and each workspace child is filtered before aggregation. Members still choose their own role; omitted or empty configuration keeps existing delivery.
- `teamai init --http` and `teamai source add-http` accept `--replace-token --token <key>` to use the supplied token without checking whether the old one works. An `sk-` token belongs to one agent, as before; other agents' credentials and workspace bindings at the same endpoint are retained. Without this option, a working agent token is still kept. This changes the connection credential only; existing model keys still require a successful configuration sync.
- The gates `teamai recall promote` applies, `min_confidence`, `min_upvoted`, `min_users` and `min_age_days`, are the `params.yaml` of the default workflow folder `teamai-promote-learning`, shipped at the values the code held. A team tunes them with `workflows/teamai-promote-learning/params.yaml` at its root, holding only the keys it changes; teamai's `WORKFLOW.yaml` and its other values stay in force. The listing, the `promote-candidate` and `promote-publish` steps and the dashboard read the same file, so none offers a learning another rejects. Pull and `teamai review --branch` refuse a value out of range or a key the workflow does not take, naming the file and the field, and the version pull last took stays in force. A member on an older teamai keeps the old gates, so upgrade every member before tuning them (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- `teamai recall maintenance --update-quality` reads which entries it drafts, `min_recalled`, `max_upvoted` and `min_users`, and how many adopted learnings each prompt shows, `max_related`, from the `params.yaml` of the default workflow folder `teamai-draft-learning-updates`, shipped at the values the code held. A team changes them with `workflows/teamai-draft-learning-updates/params.yaml` at its root; the `--dry-run` listing, the `stale` and `draft-context` steps and the dashboard read the same file, and pull refuses a value out of range or an unknown key as it does for the promotion gates (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- How long an attended session is idle before it is finished is the `idle` of the default workflow folder `teamai-finished-sessions`'s `params.yaml`, `6h`, rather than `--idle 6h` in its steps and a constant elsewhere. A team sets it with `workflows/teamai-finished-sessions/params.yaml` at its root, from `10m` to `7d`, and the listing, the dashboard's session sharing panel, the share proposals and the usage report's outcomes all count a session finished at that time; the panel and the proposals name it. `teamai session list --finished --idle` still overrides it for one listing (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- `teamai codebase --deep-enrich` writes as many component docs at once as the `concurrency` of the default workflow folder `teamai-codebase-deep-enrich`'s `params.yaml`, `5`, rather than a constant in code. A team that hits its AI tool's rate limit sets `concurrency: 2` in `workflows/teamai-codebase-deep-enrich/params.yaml`, from 1 to 20; `teamai import` keeps the `5` that `teamai-import-from-repo` passes (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- A team changes one file of a teamai default hook, rule or workflow folder by keeping that file in a folder of the default's name; every other file stays teamai's and keeps its improvements. Contracts such as the recall rule's kept lines and a hook default's keys are checked on the resulting folder. A team file that replaces no file of the default: pull warns, names it and keeps teamai's file, and `teamai review --branch` fails. A run of such a folder records the teamai version it took files from, and `teamai list --json` marks each file's layer.
- Agents and scorers can be folders. `agents/[<ns>/]<name>/AGENT.md` is delivered like a rule folder and names its files with `${TEAMAI_AGENT_DIR}`; Claude Code gets the user-scope directory in `additionalDirectories`, and another tool that cannot read it gets a warning. `scorers/[<ns>/]<name>/SCORER.md` names its files with `${TEAMAI_SCORER_DIR}`, and the judge reads them in its evidence directory.
- `teamai update` records every TeamAI copy this machine runs from in `~/.teamai/installations.json`, and `teamai update` and `teamai doctor` list them. With `updatePolicy: auto` and `updateOtherInstallations: true`, an update of a running copy that is already current can update one other registered npm-global copy per run under its own `--prefix`; npm exiting 0 without changing that copy is a failure. Volta, vendored and local copies are listed with their manual remedy and are never passed to npm (for [#1753](https://github.com/Tencent/teamai-cli/issues/1753)).
- Workflows, hooks, rules, MCP servers and benchmark suites can be folders, as skills are: a directory under the type's directory, at any depth, that holds the type's marker (`WORKFLOW.yaml`, `HOOK.yaml`, `RULE.md`, `MCP.yaml` or `SUITE.yaml`), with the files the resource needs beside it. Only that exact name is a marker, so `rule.md` is read as before. A folder names its own files through `TEAMAI_WORKFLOW_DIR`, `${TEAMAI_HOOK_DIR}`, `${TEAMAI_RULE_DIR}` or `${TEAMAI_MCP_DIR}`, which are reserved team env names. A folder that is a symlink is not read, and pull and `teamai review --branch` name it. Pull copies a hook, rule or MCP folder beside the configuration that names it: `~/.teamai/<type>/` in user scope; in a workspace, each worktree's `.teamai/delivered/<type>/` for rules and MCP servers, which git ignores whatever `sharing.gitExclude` says, so a pull in one worktree never changes what another runs or reads; and for hooks, which every worktree of a remote team's workspace runs from the same entries, `~/.teamai/projects/<slug>/hooks/`, or each single-repo worktree's `.teamai/delivered/hooks/`. It writes that path with forward slashes and no quotes. A rule folder keeps its path across versions, and a file a new version drops stays until the folder goes. A hook or MCP folder sits at `<name>.<version>/`, the version taken from its files, `HOOK.yaml` or `MCP.yaml` included, and a version's files never change, so a tool whose configuration pull could not rewrite, or one the member excluded, keeps running the files it was written with. Every checkout of one commit gives the same version, since a file counts as git stores it, and pull copies none of the files git ignores. A folder holding a git submodule or a repository of its own is refused. In single-repo, editing only a script rewrites the folder's path in `.claude/settings.json`. Pull removes a folder once the team drops it and no configuration names it. Uninstall keeps a delivered folder that a file it leaves still names, in any worktree, and says which file. `SCORER.md` and `AGENT.md` are reserved as well. Upgrade every member before committing a folder: an older teamai skips it, or reads each of its files on its own (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787), [#1791](https://github.com/Tencent/teamai-cli/issues/1791)).
- A workflow can be a folder, `workflows/[<ns>/]<name>/WORKFLOW.yaml`, with the scripts, prompts and notes it needs. Every process a step starts gets `TEAMAI_WORKFLOW_DIR`, the run's own copy of the folder, which stays as the run started it whatever a later pull does. `workflow resume --claim` rebuilds that copy on another machine, and `doctor --fix` removes a copy no run and no pulled workflow uses; a run it swept past `workflows.retention` uses none. `prompt_file` and the new `answer_file` name a file of the folder. A workflow folder holds UTF-8 text only, 1 MB in all, and no symlink, or pull refuses it with `workflow_folder_invalid`; a file and a folder of one name leave the workflow nothing to run, and pull skips a `teamai-` folder that names no default, with a warning. `teamai status` counts a folder as one workflow, single-repo push sends every file of it, and a benchmark arm cannot run one yet (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- The defaults `teamai-import-from-mr`, `teamai-codebase-deep-enrich` and `teamai-import-from-repo` are workflow folders. What they ask the AI tool is in files of their own, `draft.en.md` and `draft.zh.md`, `component.md`, `architecture.md` and `scenarios.md`, and `narrative.md`, with the same text as before, and each folder has a `README.md` on its inputs, outputs and settings. To change a prompt, copy that file from the installed package to the same path in the team repo, edit it and push; the folder's other files stay teamai's, and a team's `workflows/<name>.yaml` still replaces the default as before. (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- A team hook can be a folder, `hooks/[<ns>/]<id>/HOOK.yaml` beside the scripts it runs, with the keys of a `hooks.yaml` entry except `id`, `roles` and `projects`; `${TEAMAI_HOOK_DIR}` in `command` names the folder. In single-repo, Claude Code's command names it through `$CLAUDE_PROJECT_DIR`. `requireTeamScripts` keeps a folder hook whose command names `${TEAMAI_HOOK_DIR}`. `${TEAMAI_HOOK_DIR}` in `hooks.yaml`, or an id that is both an entry and a folder, stops team hooks for the run, and `teamai review --branch` fails a branch with either, or with a `HOOK.yaml` that does not parse. A single-repo worktree's folders are removed on uninstall. Once a worktree is removed, the next pull of another worktree, or `teamai doctor --fix`, removes the team hook entries it left in HOME (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- A team MCP server can be a folder, `mcp/[<ns>/]<name>/MCP.yaml` beside the files it runs, with the keys of an `mcp.yaml` server except `name`, `roles` and `projects`, stdio only; `${TEAMAI_MCP_DIR}` in `command`, `args` and `env` names the folder for every tool `mcp/mcp.yaml` reaches. In single-repo each tool's MCP file holds the worktree's absolute path. `requires` and `sharing.mcp.allowedCommands` apply to the runner, as for any server. A folder with `transport: http` or `sse`, `${TEAMAI_MCP_DIR}` in `mcp.yaml`, or a name that is both a server there and a folder stops team MCP for the run and keeps what is installed (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- A benchmark suite can be a folder, `benchmarks/[<ns>/]<suite>/SUITE.yaml`; `suite.yaml` keeps working. A directory holding both is invalid, and pull and `teamai benchmark try` name both files. Docs and messages show `SUITE.yaml` (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- teamai's hints keep their thresholds and texts in default hook folders the package ships: `hooks/teamai-friction-reminder/`, `teamai-mr-hint/`, `teamai-todowrite-hint/`, `teamai-env-hint/` and `teamai-package-hint/`, each with a `README.md` listing its parameters, ranges, variables and switches. A team replaces one with a folder of the same name at the root of its repo: `HOOK.yaml` holds `description` and `with:`, where a key left out keeps teamai's value, and each text is `<text>.md` with `{{ name }}` variables. Pull refuses a replacement that sets a parameter out of range or one the default does not take, reads a variable its text does not offer, leaves a text out, has a `command`, or sits in a namespace, names why, and keeps teamai's folder in force. Each hint reads the replacement in every tool, the older `teamai contribute-check`, `mr-hint` and `todowrite-hint` entry points included. With `language: en` or `zh`, a hint prints `<text>.en.md` or `<text>.zh.md` when its folder has one. With no replacement every hint prints what it did, except that a team with `language: zh` now sees the friction reminder in Chinese (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- The friction reminder's reasons are texts of `hooks/teamai-friction-reminder/`, `reason-interrupt.md`, `reason-tool-reject.md`, `reason-correction.md` and `reason-tool-error.md`, with `{{ count }}`, `{{ times }}` and `{{ tool_calls }}` worded in the language of the file read. A team rewords one with a file of that name in its folder, and a team with `language: zh` now sees them in Chinese rather than in English inside the Chinese reminder (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- A team rule can be a folder: `rules/[<ns>/]<name>/RULE.md` beside the files it sends the agent to, named by its path as a rule file is. `RULE.<language>.md` gives the body for a `language` under the frontmatter of `RULE.md`. Pull copies the folder to each worktree's `.teamai/delivered/rules/`, which git ignores, and puts its path, with forward slashes, in place of `${TEAMAI_RULE_DIR}`: every tool reads it there, a tool that reads nothing outside the project by its path from the project root. A user-scope rule names `~/.teamai/rules/`, granted to Claude Code through `permissions.additionalDirectories` in `~/.claude/settings.json` (uninstall takes it back), and pull warns once for each other tool that may ask before reading it. Push proposes nothing from a folder's copies. teamai's recall rule is now the folder `rules/teamai-recall/`, which a team replaces with its own at the root of the team repo; pull refuses a replacement missing a line recall needs or holding a link, keeps teamai's, and `teamai review --branch` fails it. Upgrade every member before committing a rule folder (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- The dashboard's Resources page has a Resource layers panel: for the selected workspace, every definition of each workflow, hook, MCP server, benchmark suite and rule folder, with its layer (teamai's default, the team root, or a namespace), whether it is a file, folder or entry, what it replaces, and whether pull uses it, with what pull prints and the fix when it does not. A folder's row lists its files with size and executable mark, the total against a workflow folder's 1 MB limit, where pull delivers it, and the command it runs; a rule folder's names the language file its text comes from and where each tool reads `${TEAMAI_RULE_DIR}`. teamai's recall rule and its five default hooks are listed beside the team's replacements, the hooks with each `with:` parameter against teamai's, and a default workflow that cannot start against the team's workflows is shown as held. The Overview counts the problems and links there. Names, paths and sizes only, never a file's content or an env value (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- OpenClaw, Hermes and DeepSeek Harness write team MCP servers and HTTP-delivered models to their user config files, through the same pull, `teamai mcp list`, doctor and uninstall as other tools. Workspace MCP ownership and reporting stay with the workspace: uninstall keeps entries another workspace still owns and preserves member edits. Unreadable ownership records keep the config and retry records intact; removal counts include only entries actually deleted. Delivered models are added beside the member's settings, without changing the current model, primary or fallbacks.
- Shared MCP delivery recognizes matching records from other scopes when updating a server. Uninstall also protects surviving owners in previously used config files after a tool home changes.
- Antigravity CLI (`agy`) is a built-in tool: `teamai init --agent agy` delivers skills, rules (`trigger: always_on`, or `model_decision` for a rule with `paths:`), team culture, agents (with agy's own tool names), MCP (user `~/.gemini/config/mcp_config.json`; a project's through a `.agents/plugins/teamai` plugin) and hooks, the team's `tools: [agy]` hooks included, to `~/.gemini/config` and a project's `.agents`, never to Gemini CLI's files. teamai records agy's skill loads and tokens, reads its sessions (read-only: `session migrate` takes them to other tools), switches it to a `gemini`-protocol model gateway with `teamai models switch`, and runs its own AI calls, local workflow steps and local scorer judge on it (for [#1426](https://github.com/Tencent/teamai-cli/issues/1426)).
- Antigravity 2.0 and Antigravity IDE get what a pull delivers for agy, since they read the same `~/.gemini/config` and `.agents`: skills, rules, team culture, MCP servers and hooks, the team's included. Antigravity 2.0 also runs the agents, and its conversations are read beside the CLI's as `agy` sessions, with their tokens on the dashboard. The tool shows as Antigravity in `init`, `doctor` and the docs. An alias effort for agy now says to write it into the model id, such as `gemini-3.8-flash-high` (for [#1426](https://github.com/Tencent/teamai-cli/issues/1426)).
- A coding session can run a team workflow with `--driver skill`. `invoke: allow`, `ask` or `deny` (the default) in a workflow says whether an agent session may start it, and `alias` gives it a second name for `workflow start`. `teamai pull` writes a skill for each `allow` or `ask` workflow, which sends the agent to `teamai skill get workflow`: `workflow-<alias>` when its alias starts it, else `workflow-<name>`, and a default's own name, such as `teamai-share-session`. The alias is the name people see: `teamai list workflows` shows `alias (name)`, and a run record carries it, so the dashboard's Workflow Runs page shows it first. Command steps run in background processes, prompt steps in child agents the session starts, a required approval goes only to the person, and scored steps are judged in the background by the confined judge of the session's tool. `teamai skill get workflow-local` covers unattended runs with the local driver. teamai before 0.28.0 drops a workflow that sets `invoke` or `alias`, and `teamai review --branch` warns about each one (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- With `--driver skill`, the session's agent works an `interactive` step with the person. A host that makes a worktree for each child has TeamAI check and adopt it, and a host that starts no child has the agent work each step in the checkout itself. A run the session cannot finish goes to the local driver: describe routes it there before it starts when a step that waits for env or a budget works in a workspace the run opens, and otherwise the session hands the person `teamai workflow resume <run>` once only those steps are left (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- `teamai workflow resume <run> --driver skill` continues a published run from a coding session: it claims the run as `resume` does, with `--claim` from the install that owns it, takes the options of a skill start, and answers the first turn. `next --takeover` with `--driver skill` drives a run this machine has that no session drives yet (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- `teamai workflow next --prepare` has TeamAI prepare a leased workspace, and `report` commits, pushes and fills `changes` or `read` for it. `--prepare --attempt <attempt>` prepares an attempt the driver already leased, and `--adopt <dir>` runs it in a place the host made (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- A workflow run is attended or unattended: `TEAMAI_MODE` (`attended` or `unattended`) decides, else `CI`, else attended. Every process TeamAI starts for a step, setup included, gets the run's `TEAMAI_MODE` with either driver. In an unattended run, `workflow start --describe --driver skill` asks no question: it answers the recommended start with `--auto-approve`, or `denied` for a workflow that needs a person (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- `driver.can.env` takes `"commands"`: the driver scopes team env for command steps and setup only, and a prompt step with `requires.env` waits (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- `teamai pull --team-ref <ref>` pins a workspace and its checkouts to a team branch, tag, or commit. Later pulls and hooks follow the pin; passing the default branch unpins. Revision switches remove unchanged copies the new tree lacks, keep edits, and block all pushes while pinned. `--team-ref` with `--dry-run` is refused. `status` shows the pin. An older CLI saving the workspace's local config drops `repo.ref`, which unpins it (for [#1183](https://github.com/Tencent/teamai-cli/issues/1183)).
- teamai's own AI calls (enrich, codebase, import, promote) also run on OpenCode, Cursor CLI, Copilot, Qoder, Kiro, Pi, Oh My Pi, Muse Code and Hermes. `TEAMAI_AI_TOOL`, then `ai.tool` in the workspace's config, then `ai.tool` in `~/.teamai/config.yaml`, picks the tool instead of the first one installed; `~/.teamai/config.yaml` may hold only `ai` on a machine with no user-scope install. Without them, a machine with no Claude Code or Codex now uses OpenCode before CodeBuddy. Workflow prompt steps run on CodeBuddy and WorkBuddy, and fall back to `TEAMAI_AI_TOOL`, `workflows.tools.default` and the two `ai.tool` levels, in that order. Cursor CLI, Pi and WorkBuddy can judge scorers (for [#1389](https://github.com/Tencent/teamai-cli/issues/1389)).
- `teamai workflow publish` offers a running run, and `teamai workflow resume --next` claims the oldest one a runner can finish in a checkout of the same business repository, so a CI job finishes the runs members start. Any claim, or the owner's own resume, takes the offer away, so two runners never drive one run. `teamai workflow resume` with no run id lists the runs this checkout can resume, and the dashboard's Workflow Runs page shows the runs handed over with the command that takes each (for [#1390](https://github.com/Tencent/teamai-cli/issues/1390)).
- teamai ships default workflows a team gets without writing them: `teamai-share-learnings` shares what a session taught as team learnings, one or several after one approval, each recorded as an outcome of the session, then runs `teamai-share-session`, which publishes the session's transcript and scores it. pull writes no `teamai-share-learnings` skill while recall is off or the source is read-only, since its learning step runs `share`, and `teamai recall enable`/`disable` add or remove that skill at once. A team file of the same name replaces a default; for one name the project's team file wins, then the user scope's, then teamai's default. A team `teamai-share-session` keeps the six inputs `teamai-share-learnings` passes it, with their types: with other inputs, or one of another type, pull warns and writes no `teamai-share-learnings` skill, `teamai-share-learnings` refuses to start with `invalid_inputs` before any learning is shared, and the friction reminder goes back to `teamai skill get share`. `teamai list skills -v` labels the skills pull generates for workflows `[workflow]`. `teamai list workflows` shows each workflow's source (`team` or `default`), `workflow start --describe` reports it as `source`, a run records it as `origin` with the teamai version of a default, and the dashboard's Workflow Runs page shows it in a Definition column, with the learnings a run shared beside its pull requests in an Outcomes column. A run of a default continued on a machine whose teamai ships another version of it refuses with `definition_mismatch` (for [#1388](https://github.com/Tencent/teamai-cli/issues/1388)).
- `workflow start --describe teamai-share-learnings --driver skill`, and the same for `teamai-share-session`, proposes a `value` and a `why` for each input, for the calling session: the session and its tool, publishing when the attended publish policy is `ask`, the scorers that sample the session when attended scoring is `ask`, and whether teamai's own judge or the session's agent judges. A team override gets values for the inputs that keep their name and type (for [#1388](https://github.com/Tencent/teamai-cli/issues/1388)).
- The dashboard's Overview has a **Member settings** panel: for the selected workspace, each member setting some level sets, its value, the level and file that set it, and what the levels below say, as `teamai doctor` lists them, plus the keys of a settings-only `~/.teamai/config.yaml` that nothing reads. The Session sharing panel names the setting behind the daily judging limit (for [#1459](https://github.com/Tencent/teamai-cli/issues/1459)).
- `teamai benchmark run <suite>` runs a benchmark suite from `benchmarks/<suite>/`: each task, a starting commit with a check or success criteria, goes to every arm (a tool, model, team revision or team workflow) a few times, each trial in its own clean clone on a machine declared a sandbox. The run prints a pass-rate table and publishes its record for the dashboard's Benchmarks page. `try` checks one task before it joins a suite, `plan` and `report` print the plan and the table, and `--fail-on-regression` fails a CI job when an arm's pass rate dropped by more than chance against the last comparable published run. It runs as `teamai-benchmark`, a default workflow the team can replace (for [#1180](https://github.com/Tencent/teamai-cli/issues/1180)).
- Ask the session that finished a bug fix, a feature or a refactor to keep it as a benchmark task: `teamai-session-to-task`, a default workflow, drafts the task file with you and proposes it to the team as a pull request. describe proposes the commit the session started at, the commit at `HEAD` that completes the task and the suite whose repo is the checkout's origin, says why for each, and names a task that already comes from this session or commit. The benchmarks guide has a team repo CI job that tries each new task with `teamai benchmark try` (for [#1402](https://github.com/Tencent/teamai-cli/issues/1402)).
- Every skipped workflow step says why in its run file's `message`, and the dashboard's run page shows it under the step's status: an `if` that is false, with the expression as written, a step it needs that failed, was cancelled or was skipped, a stopped run or workflow step, a `for_each` item after one that did not succeed, a spent allowance, or an approval answered no (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A workflow step with `deliver: publish` in `workspace: { team: { branch: teamai-reports } }` (or `teamai-learnings`) runs in a checkout of origin's tip of that branch, and teamai pushes what it staged in the member's own paths, such as `scores/<member>/`, without merging the default branch in. Offline, the commit waits on this machine, and the next `teamai pull`, `teamai score --push` or `teamai score --drain` sends it; `--drain` names the branch whose data stays pending and exits 1. In an isolated run, such as a benchmark run, the step is skipped, so its driver needs no team workspace. `teamai-score` uses it: its `publish` step publishes each judged group's labels, without reasoning, as the group finishes, and a team `teamai-score.yaml` that drops that step or publishes elsewhere is refused `score_override_publish` (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- `teamai-score`, a default workflow, labels one workflow pass, session or team session with its scorers. Its command steps run the score verbs `teamai score plan`, `evidence`, `stage check|ci|protected`, `label`, `write`, `publish` and `settle`, which answer `score_attempt_required` outside a `teamai-score` run, and its judge is a prompt confined to the evidence. `teamai score --run`, `--session` or `--team-session` with `--scorer` starts it with `demand: named` on the driver `--driver` or `workflows.driver` names, else the local driver, and prints the labels it wrote; `--driver none` only starts it, and `--label <value>` records a person's label on a session. A scorer's `stages:` picks which of `check`, `ci` and `protected` may decide it before its judge (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A team replaces `teamai-score` with its own `workflows/teamai-score.yaml`, which may reword the judge prompt or drop the `ci` and `protected` stages. Pull refuses a file that changes what a label means, with a `score_override_*` code, and another workflow with `alias: teamai-score` (`default_override_alias`); teamai's default runs instead. Inside a project, a user-scope `teamai-score` is ignored. Another workflow runs it as a `workflow: teamai-score` step, and pull warns on such a step with no `timeout`. Pull refuses `scorers:` on a step that runs `teamai-score` or `teamai-finished-sessions` (`judging_scored`), so a judging run is never judged. A step with `scorers.start: workflow` leaves its passes to its workflow's own `teamai-score` steps (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- Workflow keys any workflow can use: `continue_on_failure: true` lets a step fail without failing its workflow; `private: true` keeps the workflow's step sessions and outputs on this machine, publishes no record of its runs and leaves them out of the dashboard's Local runs; every step of a run gets one `$TEAMAI_RUN_DIR`, removed when the run ends; a run records who started it in `startedBy` (`person`, `agent` or `cli`); `run.id` reads the root run's id; and a prompt step's `model` may be a template, rendered when the step is leased (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- `workspace: { confined: <dir> }` runs a prompt step whose tool reads that one directory and nothing else, at the isolation the `confined.json` there asks for. The local driver runs it in a judge profile. The skill driver runs it in the background on a `verified` tool, or in a fresh subagent at `best-effort`, and gives one up that it can never take once nothing else of the run is left and `continue_on_failure` allows it. A driver of your own is given such a step once it declares `can.confined` offers (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- `teamai benchmark run <suite> --task <id> --arm <name>`, each repeatable, runs only those tasks and arms, through the new `tasks` and `arms` inputs of `teamai-benchmark`; an unknown name is refused before any run starts. The dashboard keeps a suite's newest run of every task and arm as its current version. The regression gate moves into `teamai-benchmark.yaml` too, as a `regression` step that reads the `fail_on_regression` input, so `--fail-on-regression` fails a job under any driver that runs the workflow. teamai's own `teamai-benchmark` is `invoke: deny`, so it runs under `--driver local`, and a `--driver skill` start of it answers `invoke_denied`; a team copy with `invoke: allow` gates under `--driver skill` too (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A `team.branch` template may read the outputs of the steps its step needs, rendered when the step is leased, and the skill driver runs team workspace steps on a host that starts child agents. A change the clone reaches through a symlink is refused with `push_failed`, and a pull request whose branch changes one file is titled after it. `teamai-session-to-task` drafts and proposes the task from the team workspace, on `teamai/session-to-task/<suite>/<id>`, and asking again updates the same pull request (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- The dashboard's run details list each scorer of a pass judged here with its judging state, such as waiting for CI, lapsed or failed, why it has no label, the command that judges it again, and its `teamai-score` runs. **Judging on this machine**, below Local runs, counts this week's labels and judge tokens, what decided them, the missing labels and why, and session launches per day against `daily_limit` (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- `workflows.driver` names the driver `teamai score`, `teamai score --drain` and a session start's judging use when no `--driver` is given: `local`, the default, `none`, which leaves the run to any driver's `teamai workflow next` and says so, or the name of another driver. A run for a driver this machine does not run starts waiting for it, and the command prints how to drive it here with `teamai workflow resume <run> --driver local`. It is read from the scope's `config.yaml`, then `~/.teamai/config.yaml`, then the team's `teamai.yaml`; `skill` and `fleet` are refused as a default, and `teamai doctor` names the file that set it. Every driver can run the judging workflows: the skill driver also judges on a host that starts no child agent, in the background at best-effort on the session's tool (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).

- A workflow's header takes `workspace: new`: started on its own, the whole run works in one copy and ends by naming its branch, such as `Run r1a2… left its changes on branch teamai/r1a2…/_run. Bring them in with: git merge teamai/r1a2…/_run`; run from a step inside a copy, it continues that copy and opens no other. `pull` refuses a `workspace: read-only` step that runs such a workflow (for [#1689](https://github.com/Tencent/teamai-cli/issues/1689)).
- `teamai workflow resume --next` takes a run whose person step is only possible later, and skips only a run whose ready steps need a person now. A runner that reaches a required approval, an `interactive` step or a choice without a default publishes the run offered on `teamai-reports`, names the step and `teamai workflow resume <run> --claim`, and exits 0; the next runner leaves it, and the `resume` list shows it as `needs a person`, or `may need a person at <step>` while it is only possible. An unattended `start --driver local` and an unattended `--driver skill` session hand the run off the same way (for [#1689](https://github.com/Tencent/teamai-cli/issues/1689)).
- A run that succeeds deletes, here and on origin, each `teamai/<run>/…` branch whose tip a branch that stays holds: a pull request branch or the run's final copy. `teamai doctor --fix` removes what runs settled longer ago than `workflows.retention` (a duration, such as `14d`, the default, or `never`) left: branches, worktrees, kept refs and base pins, except pull request branches, also of runs other machines published. Workflow durations take the unit `d`. `teamai doctor` and the dashboard's Member settings show where `workflows.retention` comes from, and a settled run's details list its branches: kept and why, deleted, or kept for inspection until a date (for [#1689](https://github.com/Tencent/teamai-cli/issues/1689)).
- `steps.<id>.pr` is `{ url }` on a `deliver: pr` step that opened or took a pull request, and `null` otherwise, so `if: steps.fix.pr == null` tells a step with nothing to deliver apart; `steps.<id>.results[n].pr` and `steps.<id>.passes[n].pr` read it per item and per pass. A `cancel` reports its run record as published when it published it, and `teamai score --drain` says the step sessions of one run it cannot read in one line (for [#1689](https://github.com/Tencent/teamai-cli/issues/1689)).

- Every AI call teamai makes for a feature now runs in a default workflow a team can replace with a file of the same name: `import` (`teamai-import-from-repo`, `teamai-import-learnings`, `teamai-import-rules`, `teamai-import-from-iwiki`, `teamai-import-from-mr`), `teamai ci extract-mr` (`teamai-ci-extract-mr`), `codebase --deep-enrich` and enrich (`teamai-codebase-deep-enrich`, `teamai-codebase-enrich`), `recall promote` (`teamai-promote-learning`) and `recall maintenance --update-quality` (`teamai-draft-learning-updates`). A workflow asks an AI tool through an `answer` step, which may take `workspace: new` to read a worktree of its own, so the answers of a fan-out run side by side; a command step may declare the paths it `writes`; a workflow may give its inputs defaults; `steps.<id>.failure` says why a step failed (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- `teamai session show <sessionId> --source <platform>` prints a session of this machine, redacted, and `teamai session list --finished --all --within <duration>` lists every finished session to share learnings from. `teamai-share-learnings-from-sessions`, a default workflow, offers them one by one (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- `teamai-try-scorer` runs scorer files against sessions and a control before a team adopts them, and warns when a rubric passes the control; `teamai-new-scorer` drafts a scorer with you, tries it and proposes it as a pull request (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- `teamai recall promote <learningId>` without `--category` has the member's AI tool pick the category and say why, instead of taking the keyword suggestion (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- A member's `scoring.skill_routing` and `scoring.recall_adoption` in `config.yaml` win over the team's; `~/.teamai/config.yaml` can only turn them off. The routing rubric ships as the default scorer `teamai-routing`, which a team replaces with `scorers/teamai-routing.md` (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- A benchmark judges every arm with the same instrument: start pins, per scorer, one judge tool (its `tool`, else `defaults.tool`) and its model, the plan and record keep them as `judges`, and each trial's verdicts say who decided them (`check` or the judge's tool, model and effort) and whether that is what the plan pinned. A task's check decides its trial with no judge launched; a task takes a `check`, `successCriteria` or both, and with both a failing check decides and a passing one leaves the trial to the judge. Results compare two arms only on pairs one decider judged, and name the pairs left out (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- `teamai-correctness` is a default scorer a team replaces with `scorers/teamai-correctness.md`: its labels, scores and `passingScore` judge every task with success criteria, and a graded rubric adds a Mean correctness score column to the results. A task lists `scorers` of its own beside the suite's, and the results show each arm's pass rate per scorer with its 95% interval (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- The usage table shows cost per passed trial and each arm against the defaults arm: `dominates: same pass rate, 56% cheaper per passed trial; 0 pp (-30 to +30, not separated)`. `teamai benchmark run` prints what the run will cost before it starts, from the newest earlier succeeded run of the suite, and the results show it beside what it cost (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- `calibration: { rate: 20 }` in `suite.yaml` has the correctness judge also label that share of the trials whose check failed on a task with a check and success criteria, storing nothing; the results show each judge's false pass rate with its 95% interval as Judge calibration (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- The dashboard's Benchmarks page shows who judged each task (`check (8) · claude claude-sonnet-5-5 (6)`), each judge's calibration, each arm's pass rate per scorer, each arm against the defaults arm, and a run's cost beside its estimate (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- Build a suite from past sessions: `teamai-sessions-to-tasks`, a default workflow, lists with `teamai session list --finished --all --suite benchmarks/<suite> --sizes "S=40,3 M=200,10 L=800,30"` the sessions of this machine, and the ones teammates pushed, that ended in a commit of the suite's repository, with the start and solution commits and the size of the change, and drafts a task from each one you pick. The Stop hook records how a session ended, and `teamai session show --team-session <name> --author <member> --suite benchmarks/<suite>` reads a pushed one, for the suite's repository wherever it runs (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- `teamai pull` writes `~/.teamai/bin/teamai` on macOS and Linux for members of Claude Code, Codex, `claude-internal`, `tclaude`, `codex-internal` and `tcodex`, whose hooks start teamai through it without waiting for a login shell.
- `teamai doctor` checks `~/.teamai/bin/teamai` when a tool's hook file has an entry that starts teamai through it. When the file is gone, out of date, or names a Node or a teamai that no longer exists, the hook still runs but waits for a login shell first; doctor names the hook files and says to run `teamai pull`.
### Changed

- A team's `rules/teamai-recall/` is checked against the same contract as a default hook's folder. Pull names every line a text is missing, not only the first, and refuses a recall text that holds `{{ }}`, which the recall rule offers no variable for (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- Pull reads every folder marker, so the skipped-folders warnings are gone: the doctor check, the list in `teamai status` and the dashboard's Skipped folders panel. A checkout record from an older release that lists skipped folders makes the next pull sync in full once, so it delivers them.
- `teamai push` refuses to put a rule, agent or scorer file inside a folder of its type: `<path>/ holds <MARKER>, so the file would be one of its files, not a resource of its own.` A scorer folder pushes as one scorer.
- A teamai default scorer is replaced by a file only, `scorers/teamai-<name>.md`. Pull warns about `scorers/teamai-<name>/SCORER.md`, names the file to keep instead, and teamai's default keeps running.
- What teamai delivers is called a resource everywhere a member reads it, and the mode where the team repo is the project's own repo is called self mode, as `--self` and `repo.kind: self` name it. `teamai init --help`, `codebase --lint` (`Resources: N`), benchmark output (`Resource effect`, `team resources`), the dashboard (`Team resources`, `Resource effect`, `RESOURCES`, 团队资源) and the docs no longer say asset, AI asset or single-repo mode.
- On Windows, workflow commands, checks and place setup run in Git Bash instead of cmd.exe, so `"$NAME"` reads the step's `env` as it does on Linux and macOS, and the default scoring, finished-sessions, benchmark and sharing workflows reach their work. A command written for cmd.exe needs rewriting for a POSIX shell. Without Git for Windows, teamai warns and keeps cmd.exe.
- MCP injection, removal and `uninstall` leave an invalid Codex `config.toml` and its ownership records unchanged, report the file, and exit 1, including with `--dry-run`. They used to edit the invalid TOML or drop its ownership records and report success. Valid TOML with a leading UTF-8 BOM remains supported.
- `teamai import --dir`, `--from-repo`, `--from-repo-list` and `--from-org` exit 1 when a codebase's deep enrich leaves component or architecture docs missing or fails, and print the command that resumes it: in a team repo the same import without `--incremental`, keeping `--max-files`, `--domain` and `--ssh` (`--from-repo <url>` for each unfinished repo of a batch), with `--output` `teamai codebase --deep-enrich --output <dir>`. The extracted evidence is still published, and a deep enrich error is now a warning instead of a debug line. A deep enrich refused at a symbolic link says to replace it before retrying. The teamwiki update of `import --from-mr` and `teamai ci extract-mr`, and `codebase --upgrade-wiki`, still exit 0 (for [#1500](https://github.com/Tencent/teamai-cli/issues/1500)).
- `teamai init --http` exits 1, before it writes anything, when the HTTP local agent already uses another endpoint or token; `--force` replaces it as before. Running it again with the same endpoint and token succeeds, and a first `init --http --scope user` now sets up the local agent and its token file, which it used to skip without saying so. An endpoint in `TEAMAI_HTTP_ENDPOINT` does not count as an existing local agent. `teamai source add-http` on the endpoint already set up, without `--token`, keeps the stored token instead of clearing it (for [#1500](https://github.com/Tencent/teamai-cli/issues/1500)).
- In a project with Muse Code and Antigravity CLI both installed, `.agents/agents` holds agy's copy of each agent, since agy is known to read it; Muse Code, whose project agents read is unknown, gets none there (for [#1426](https://github.com/Tencent/teamai-cli/issues/1426)).
- `teamai pull` exits 1 when the team repo cannot be fetched, as it already did for a pinned ref. A pull a session hook or git hook runs (`--silent`) still exits 0 and records the failure as before (for [#1500](https://github.com/Tencent/teamai-cli/issues/1500)).
- The friction reminder offers the `teamai-share-learnings` workflow, which teams can override with `workflows/teamai-share-learnings.yaml`. It fires on the same Stops as before, at most once per session, and keeps its old text, naming `teamai skill get share`, in a session teamai launched, in a workflow worktree, in an unattended session, while the session drives a workflow run that is not done, and when the team's `teamai-share-learnings` sets `invoke: deny`. A session resumed more than a day after its reminder is no longer reminded again. In the dashboard, attended `ask` now reads "proposed when the friction reminder offers teamai-share-learnings" (for [#1388](https://github.com/Tencent/teamai-cli/issues/1388)).
- Member settings in `~/.teamai/config.yaml` now apply in every workspace and self scope whose own config does not set them, also in workspaces of other teams, and that file needs no `repo` or `username`. A member with a user install who set one there for user scope only, such as `recallEnabled`, `coAuthorEnabled`, `usageReportEnabled` or `workflows.*`, sees it apply in their workspaces too. `updatePolicy` and `autoCompactTokens` act on the whole machine, so one scope decides them: the user scope when there is one, else the workspace or self scope that runs, which takes them from `~/.teamai/config.yaml` when its own config leaves them unset. `teamai doctor` lists each member setting with the level that set it. An AI call fails when the workspace config where it runs cannot be read, a bad `workflows.allow` in `~/.teamai/config.yaml` stops workflow commands, the HTTP local agent reads `codexTrustEnabled` from that file, and a stop hook prices with its scope's `modelAliases` (for [#1459](https://github.com/Tencent/teamai-cli/issues/1459)).
- `scoring` in `~/.teamai/config.yaml` now applies in every workspace and self scope, to each mode and limit their own `config.yaml` leaves unset, and only where it is stricter than the team: it can turn a mode off, lower `daily_limit` (counted in each workspace, as the team's is) or ask for `verified` isolation, and never starts judging. It used to apply only in user scope. `teamai doctor` prints `Session judging` with what set each mode and the daily limit, and names `~/.teamai/config.yaml` for a publish policy a workspace takes from it (for [#1459](https://github.com/Tencent/teamai-cli/issues/1459)).
- With `--driver skill`, the start question says what each optional approval and choice guards: the command, prompt step, workflow or end it comes before, or the steps that wait for it, and a choice's options and default. It used to list only the gated steps' names. The workflow's `facts.gates` in the describe reply gains `guards`, plus `options` and `default` for a choice and `deliver` for an approval before a pull request, and drops `hasDefault`, which `default` replaces (for [#1416](https://github.com/Tencent/teamai-cli/issues/1416)).
- Sessions a workflow step launches no longer count as the member's sessions, interventions, prompts and tokens, in either run mode. `stats/<member>.yaml` gains `attended` and `unattended`, which hold the part of those counts recorded in each mode; `teamai digest` and the dashboard show the rest as `not recorded`. Dashboard events, session captures, run records, step passes and score labels record `runMode`, and `teamai doctor` prints the run mode and what set it (for [#1384](https://github.com/Tencent/teamai-cli/issues/1384)).
- A session teamai starts for its own AI calls carries `TEAMAI_LAUNCHED_BY` and runs none of teamai's hooks, as a scorer judge already did, so it no longer pulls, records usage or reminds about recall. A Codex call also runs outside a git repository (for [#1389](https://github.com/Tencent/teamai-cli/issues/1389)).
- The local driver in a terminal answers optional approvals yes and choices with their default when started with `--auto-approve`. It used to ask anyway (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- `teamai push --skill` refuses a generated `workflow-<name>` skill and a skill the CLI owns, such as `teamai` (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- `teamai init` no longer pulls team skills, rules, agents or MCP before it exits. It still saves config and installs hooks. In project scope it creates a tool directory only for a tool named with `--agent` or picked in a terminal; otherwise that directory appears when the tool starts a session, and that session start pulls. `teamai pull` still does not create a missing tool directory. A tool that reads rules and MCP once, before its SessionStart hook, sees them from the following session (for [#1065](https://github.com/Tencent/teamai-cli/issues/1065)).
- `teamai push --role <ns>` fails with exit 2 when no role or project declares `<ns>` for that type, as `--project` already does. It used to write the files under `<ns>` anyway, where pull delivers them to nobody. A team with neither manifest still accepts any namespace (for [#1101](https://github.com/Tencent/teamai-cli/issues/1101)).
- `teamai contribute --namespace ""` writes to the shared root `learnings/`, also for a member whose default is a namespace. It used to be rejected, so such a member could not reach the shared root (for [#1101](https://github.com/Tencent/teamai-cli/issues/1101)).
- In single-repo mode, `teamai push` from a branch behind the default branch leaves out a team file under `.teamai/` that the default branch changed since and the member did not, and names it. It used to push the member's older copy over the teammate's change. When the member changed that file too, push stops with exit 2 and names it; merge the default branch and push again (for [#1101](https://github.com/Tencent/teamai-cli/issues/1101)).
- The session archive names a repository's directory with `~XX` escapes, such as `sessions/repos/github.com~2Facme~2Fapp`, instead of `%XX`, which GitHub and GitLab decode back into `/` and then answer 404 for in the web UI and the contents API. `teamai session push` moves an archive still under its `%XX` name, and folds in sessions an older teamai pushed there after the move. Upgrade the team together: until then, an older teamai writes under `%XX` and does not list the sessions under `~XX`.
- A scored pass is labelled by its own `teamai-score` run under every driver. The `workflow report` or `workflow next` that settles the pass starts the run and lists it in `started` until it ends, and the driver drives it: the local driver before `workflow start` returns, unattended too, where `teamai score --drain` used to judge the pass; the skill driver as a child run of the session's run; your own driver with `workflow next` and `report`. Pull warns on a `scorers.start: workflow` step that no `workflow: teamai-score` step after it scores. A run that ended more than 14 days ago gets no scoring (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A step whose scorers set `sampling: all` has each pass judged by its own `teamai-score` run, and its run ends without waiting for them: `workflow next` no longer answers `wait` with `judging`, and the run file no longer records `verdicts`. A benchmark judges its trials with the `subjects` and `score` steps of `teamai-benchmark.yaml`, and `report` lists each trial's verdicts in `table.verdicts`. A trial's `scoringCost` counts the judges whose labels decided it, no longer the ones that failed. Start refuses a suite whose judge needs `verified` isolation on a machine whose judge tools run only best-effort (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A scorer judges each pass and each session once, as `scores/marks.jsonl` in the data home records. The upgrade carries the judge attempts over there once, and `teamai doctor` says how many open passes and sessions it carried: the next `teamai score --drain`, or a session start where sessions are judged or archived automatically, starts `teamai-score` for each, a pass only within 14 days of its run's last change. A label is written under `scores/labels.lock`, so a push never clears one still being written (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- Judging a person or an agent names for a session (`demand: named`) counts toward `daily_limit`, and is never refused by it (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A group whose scorers take `ci` waits for CI that has not finished, up to the `2h` its `ci` step sets, and its mark waits too, which is not a lapse: the next `teamai-finished-sessions` judges it once CI finished. A group whose scorers do not take `ci` is judged at once (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- A run judges with the scorers of the team revision it started from, plus the member's uncommitted or unpushed edits to them at start, so a rubric edited or pushed while a run is open changes the next run, not this one. Runs started before the upgrade keep the scorers they pinned (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- Upgrading changes five things a team runs into (for [#1689](https://github.com/Tencent/teamai-cli/issues/1689)):
  - a run that succeeds deletes its intermediate `teamai/<run>/…` branches, here and on origin;
  - `teamai doctor --fix` removes a failed or cancelled run's branches and worktrees 14 days after it ended (`workflows.retention`), where they used to stay until removed by hand;
  - an unattended person step offers the run and exits 0 with a `handoff` reply, where it used to fail `hitl_required` and exit 1, which changes a CI job's exit code;
  - `teamai workflow retry` of a run past its retention is refused `run_expired`, and of a succeeded run whose branches cannot be brought back `branches_not_restored`;
  - `teamai pull` refuses a workflow that reads `pr` on a step without `deliver: pr`.
- `teamai roles add`, `update`, `remove` and `set`, and `teamai projects add`, `update`, `remove` and `set`, exit 1 when they refuse the change or it fails. They printed the reason and then exited 0, so a script or a CI job read a refusal as success. A refusal covers an unknown role or project, a duplicate id, a call with nothing to update, a namespace list that would leave a role or project with none, and a manifest that cannot be read or validated; a failure covers a preview, a worktree or a push that could not be prepared. A failed push used to leave the manifest written locally with no pull request opened. `roles set` on a team-assigned role exited 1 already, as did a dirty preview or a detached clone that an edit reports before it starts.
- `teamai roles list` exits 1 as well when the roles manifest is missing or cannot be read, which is where it already printed `✖`; `--json` still exits 0, since it answers with the member's own roles. `teamai projects list` on a team with no projects manifest still exits 0, as that team is not misconfigured.
- In a GitHub or TGit project, the MR hint shows at the session's first prompt instead of at session start, for a tool with a prompt hook: the session start looks for merged MRs after it returns, and the next prompt shows what it found, once. A hint turned off before that prompt is dropped unshown, so a later session hints those MRs again. A tool without a prompt hook still shows it at session start.

### 🐛 Bug Fixes

- Cursor runs a team's `PreToolUse` hooks. teamai wrote them into `~/.cursor/hooks.json` without mapping the event, so Cursor never called them and a hook meant to block a command did nothing. Cursor team hooks now run through teamai's bridge as the other bridged tools' do: `hooks.json` gets one `teamai hook-dispatch` entry per event, the team hooks live in `~/.teamai/team-hooks/cursor.json`, Cursor's `Shell`, `StrReplace` and `ApplyPatch` match the Claude matchers `Bash` and `Edit`, and a hook's block, context or rewritten input comes back in Cursor's reply (`permission: "deny"`, `additional_context`, `updated_input`; a blocked prompt as `continue: false`). The next pull moves the entries an earlier release wrote, and uninstall removes the bridge file (for [#2070](https://github.com/Tencent/teamai-cli/issues/2070), [#9](https://git.woa.com/teamai/teamai-cli/issues/9)).
- A team hook runs once in a `git worktree` nested inside a workspace of the same repo. Such a checkout has no teamai config of its own, so the workspace's walk never read it as a scope to keep its hooks out of, while the worktree's own pull registered it as a second workspace with a second gate: a `$PWD` there matched both and every team hook ran twice, doubling the side effects of Stop hooks and the injected context. A workspace now keeps its hooks out of every checkout registered under it, and a pull from a nested checkout gates the workspace's hooks again with that checkout left out, so each matches only the deepest scope (for [#15](https://git.woa.com/teamai/teamai-cli/issues/15)).
- Two workflow folders whose files differ no longer share a `sourceHash`. Every folder's `sourceHash` changes once with this, so a folder run published by an older teamai answers `definition_mismatch` when a newer one claims it, and the reverse; continue such a run on a machine with the teamai that published it, or start a new run. A team folder that holds only `params.yaml` no longer makes pull warn about teamai's own steps (for [#1883](https://github.com/Tencent/teamai-cli/issues/1883)).
- A recorded `toolRoots.codex` no longer re-roots Codex's shared `~/.agents/skills` read. `pull` and `doctor` check that Codex reads the directories teamai writes, and a member who recorded `CODEX_HOME` at init had the shared directory reported unread on every pull — with advice that cannot help, since the write judged unread is the shared one, not the configured path. A declared read follows a recorded root only when it hangs off one of the tool's own roots, so `~/.agents/skills` stays a read and Codex's own `skills` moves with its home (for [#1886](https://github.com/Tencent/teamai-cli/issues/1886)).
- An edit to a doc the team has, made in the docs mirror (`sharing.docs.localDir`), is offered by `teamai status` and `teamai push` at its team path `docs/<rel>`, instead of only an edit to the team clone's checkout, which `pull` keeps clean. A mirror file that matches any version of that doc in the team's history is a copy, not an edit, and is left out, so a stale copy cannot propose to overwrite the team's newer file; a file for a doc the team does not have stays where it is, since the user-scope mirror is machine-wide; an edit in the checkout still wins for the same path (for [#1851](https://github.com/Tencent/teamai-cli/issues/1851)).
- `teamai push --file <local file> --path <team path>` answers which pull request is open when the local file holds the default branch's bytes and a request of the branch --branch names still proposes others, instead of reporting that there is nothing to push and leaving that request as it was.
- `teamai push --file <local file> --path <team path>` is back: it proposes exactly one file, byte for byte, at exactly one team path as a pull request, leaving the team clone's other edits out. 0.30.0 removed it on the mistaken premise that it had never been released; it was released in 0.29.0 and documented for [#1402](https://github.com/Tencent/teamai-cli/issues/1402), and the removal left no migration path or changelog entry. `teamai-session-to-task` no longer calls it (its propose step delivers through the workflow engine), so this restoration is for members and scripts that used it directly (for [#1852](https://github.com/Tencent/teamai-cli/issues/1852)).
- The local-agent report now lists every rule the reporting tool actually receives, with its `rule_type`: rule files scanned on disk, prompts delivered through the tool's claudemd block (`prompt`), and agent hooks recorded for that tool (`hook`). A prompt or hook that shares its slug with a file in the rules directory is reported as what the manifest says it delivered, not as a rule. Entries are taken only from the current tool's user or workspace scope, an unknown version is omitted rather than invented, and a legacy manifest entry with no recorded tools counts only while the tool's managed rules block confirms the delivery. A rule the manifest does not record, and a manifest rule that does not reach this tool, now report `source: "local"` instead of `enterprise`, so a backend's counts per source move accordingly.
- Team scripts (`prePull`, `postPull`, `postInit`, `postDeploy`) are started with `windowsHide: true`, so a Windows member no longer gets a console window per script when the pull comes from a git hook that has no terminal (for [#1805](https://github.com/Tencent/teamai-cli/issues/1805)).
- A project uninstall removes a tool's machine-wide hooks when no other install on the machine runs that tool: the Codex family's user hooks, the Pi and Oh My Pi extensions and Pi's `teamai-agent-*` extensions, OpenCode's user plugin and `teamai-agent-*` plugins in every OpenCode home teamai wrote, the Kiro and Antigravity hooks, the bridged team hook file, Copilot's built-ins in `$COPILOT_HOME/hooks`, and the Hermes plugin and hook. It keeps them, and names them, while the user scope, another project, an HTTP agent or a project whose config does not parse may run the tool, and on `uninstall --agent`. The OpenClaw and DeepSeek Harness hooks follow the same rule: a project uninstall used to remove them even while another project ran them. A project uninstall also keeps the built-in hooks in a tool's home settings while the HTTP agent runs them. Removing teamai's Codex hooks also takes back Codex's trust of them in `~/.codex/config.toml`, and leaves the member's own hooks and their trust (for [#1825](https://github.com/Tencent/teamai-cli/issues/1825), [#955](https://github.com/Tencent/teamai-cli/issues/955)).
- Uninstall takes back what workflow worktrees set up in a checkout once none is left: `.teamai/workflow-worktrees`, `.teamai/workflow-hooks`, their block in `.git/info/exclude`, and `extensions.worktreeConfig`, which goes back to the member's own value. In self mode it removes the `teamai-learnings` and `teamai-reports` worktrees from the project repository, and their branches unless one holds commits origin does not have, such as a publish that could not push: that branch stays, and the preview names it. It also removes the empty agents folders self mode's init makes.
- `teamai push` ignores CRLF-only differences in `teamai.yaml` (for [#1830](https://github.com/Tencent/teamai-cli/issues/1830)).
- A call the host blocked before it ran no longer counts as a failing tool, so a Claude Code session where the auto-mode classifier timed out eight times no longer reaches the friction threshold that offers `teamai-share-learnings`. The Stop scan counted every `tool_result` with `is_error: true` that was not a permission denial as a tool error, and Claude Code marks a call it refuses to start that way; the message names the member's gateway model first (`RCH10-CQ-2MM is temporarily unavailable (timed out), so auto mode cannot determine the safety of Bash right now`), so the scan matches the sentence after it rather than the model. Such a call now counts as neither a rejection nor an error, and a session whose tools really did fail scores as before (for [#1821](https://github.com/Tencent/teamai-cli/issues/1821)).
- A Cursor hook whose command runs `teamai` is no longer removed by a built-in-only refresh. Cursor entries count as teamai's only by a built-in command marker or a managed record, as the other formats already did, so a member or team hook such as `teamai env exec -- npm test` survives `teamai hooks inject` and `teamai pull`.
- `teamai push --branch <name>` can push to the same destination again. A destination branch an earlier push left locally is checked out and extended, and one that only origin has is created from origin's tip; `git checkout -b` used to fail on the existing branch, or the new commit was rejected non-fast-forward.
- `teamai uninstall` removes what it created and then emptied: a shell profile that held nothing but teamai's block, a tool settings file whose only content was teamai's hooks, the hook wrapper in `~/.teamai/bin`, an empty `dashboard/session-owners.jsonl`, and the directories that held only those — including a profile or settings file that existed before `init` and held nothing else. `debug.log` stays, since a failed uninstall is explained there (for [#1808](https://github.com/Tencent/teamai-cli/issues/1808)).
- `hook-dispatch` removes the temp file that carries a payload to a background child on every exit, including the paths that return before reading it, and a background pass clears payload files an earlier one left in the temp directory. A Windows hook whose child exited early, or one killed before its child started, kept a full hook payload — tool input and output — in `%TEMP%` for good (for [#1812](https://github.com/Tencent/teamai-cli/issues/1812)).
- Pull says when it could not apply the team MCP servers, and why, such as `Team MCP servers were not applied: EACCES: permission denied, open '.../.mcp.json...'`. It wrote that only to `~/.teamai/debug.log`, so a failed write looked like a pull that changed nothing
- A tool teamai starts in a directory gets `PWD` set to that directory. OpenCode works in `PWD`, not in its process's directory, so a workflow step or benchmark trial on OpenCode started from a member's checkout edited that checkout instead of its own worktree or clone (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- A label a local confined judge gave names the model alias its scorer asked for, beside the model the tool reported. It named only the model, so a benchmark read every judged verdict as a deviation from its pinned judge (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- `teamai update` exits 1 when the install fails, the running install is still the old version, or the hook refresh after an update fails. It printed the failure and exited 0 before, so a script read a broken update as success. An unreachable registry with nothing newer still exits 0.
- Pending-review queue writes share a lock, so accepting or rejecting an item does not drop a section another import just queued, and two removals do not race over one temp file. A failed atomic replacement keeps the queue and removes its temp file; a busy lock reports an error for retry.
- An import or `codebase --deep-enrich` that stopped, and that `teamai workflow resume` can continue, keeps other imports out of its teamwiki until its run ends, not only while one of its steps runs; the refusal names the run and how to resume or cancel it. The import lock moves from beside the teamwiki to `~/.teamai/locks`, so an `--output` teamwiki in a checkout stays clean; an older teamai on the same machine does not see a lock this one holds (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- `teamai review --branch` in single-repo mode checks the team files under `.teamai/` on the branch. It listed them relative to `.teamai/` but read them from the repository root, so it skipped every file and reported a clean branch (for [#1767](https://github.com/Tencent/teamai-cli/issues/1767)).
- A hook dispatch that fails with an unexpected error records it in `~/.teamai/debug.log`. A git hook runs silent and a background dispatch discards its stderr, so such a failure left no trace anywhere (for [#1768](https://github.com/Tencent/teamai-cli/issues/1768)).
- Background hooks on Windows launch through headless conhost and avoid detached console creation, preventing Windows Terminal windows from opening on each dispatch (for [#1747](https://github.com/Tencent/teamai-cli/issues/1747)).
- With `language: en` in `teamai.yaml`, the recall block teamai writes into a tool's instruction file, such as `.claude/rules/teamai-context.md`, and adds through a session hook is English only. It kept the Chinese self-exemption paragraph that the `teamai-recall` rule already drops (for [#1769](https://github.com/Tencent/teamai-cli/issues/1769)).

- `teamai recall maintenance --update-quality` finds a skill that reaches the recall threshold. A skill's vote id is its bare name, while the file is `skills/<name>/SKILL.md` or `skills/<namespace>/<name>/SKILL.md`, so looking the id up as `<id>.md` never matched and every skill was skipped without a word. An entry that clears a threshold and still matches no file is now reported rather than dropped, and the type it is reported under comes from the directory that matched, so it reads `docs`, `rules` or `skills` on Windows too (for [#1735](https://github.com/Tencent/teamai-cli/issues/1735)).
- The learnings a draft incorporates are chosen by topic instead of by popularity. The most-opened entries used to take every slot before non-learnings were filtered out, so a draft could carry five popular docs and no learning at all, or one about an unrelated subject. A learning whose name, title and tags share no word with the entry is now left out, and a namespaced learning's vote id matches its file on Windows (for [#1735](https://github.com/Tencent/teamai-cli/issues/1735)).
- The Stop hook no longer waits on the team remote to push votes. The push ran inside the 4.5 s foreground budget, so on a remote a few seconds away the hook's exit cut it every time: the Stop waited 4.5 s, the vote commit stayed unpushed in the reports checkout, and the next Stop tried again until a pull carried it. The push now runs in the detached pass of Stop and SessionEnd, with a 30 s budget (for [#1766](https://github.com/Tencent/teamai-cli/issues/1766)).
- A tool call and a prompt keep the agent waiting less. On macOS and Linux, a hook with nothing to print starts the background process and exits before the CLI bundle loads: a tool call went from 177 ms to 32 ms, a prompt from 200 ms to 31 ms (median of 25 interleaved runs each, without the login shell). A prompt still runs in full while a package or contribute hint waits for it, or on a machine that syncs over HTTP. `~/.teamai/debug.log` shows `[hook-dispatch] post-tool-use/claude fast path` for each one. Outside any teamai scope the background process runs no handler and logs `no scope`, unless the machine syncs over HTTP. A config load reads `manifest/members.yaml` once per commit of the team repo, kept with teamai's other git answers in the temporary directory, so a tool call in a scope starts no git process where it started 10. Windows now keeps those answers between runs too, in `%TEMP%\teamai` when the temporary directory is inside the user's profile, as it is by default (for [#1788](https://github.com/Tencent/teamai-cli/issues/1788)).
- A session start keeps the agent waiting less. It looks for merged MRs after it returns, so it no longer waits on `git remote get-url` and `gh pr list` (or a REST call of up to 8 s). It reads the team delivery and the skills of the delivered revision once, remembering what a revision names, and on macOS reads the process table with one `ps` where it ran ten. A repeated session start in a workspace waits on 2 git processes where it waited on 7, and on one other process where it waited on 10.
- A tool call and a prompt on macOS and Linux no longer wait for your login shell to load your profile and the team env. With Claude Code 2.1.119 or later, `~/.claude/settings.json` runs the PostToolUse hook without waiting for it, except for `TodoWrite`, whose reminder still reaches the agent in the same turn. With Codex 0.148.0 or later, when every Codex build teamai finds (`codex` on PATH and the desktop app's) is that new, `~/.codex/hooks.json` does the same. Below those versions, when the version cannot be read, and for `claude-internal`, `tclaude`, `codex-internal` and `tcodex` at any version, the PostToolUse entry starts teamai through `~/.teamai/bin/teamai` and leaves the login shell to the background process. The UserPromptSubmit entry starts teamai that way for all of these tools, and a prompt is answered without the login shell once teamai has seen, from inside it, that the session's directory does not sync over HTTP. Windows and a project file a repository commits keep today's entries. After an upgrade or downgrade across these versions, the next session start or `teamai pull` rewrites the entry.
- A Stop reads the checkout with one `git status --branch` for both the session's end record and the dashboard's Stop event, where it ran three git commands.
- `git worktree add` waits the same however many worktrees the repository has: teamai's git hook adds the new checkout's git exclude lines while git waits and leaves the other checkouts to the pull it starts after. With four checkouts the wait drops from 16 git processes to 10. A pull asks git which delivered paths each checkout tracks and offers once, not once for the exclude sync and again for the check after it.
- A login bash that loads the team env asks git for the directory's repository once, not once for each of the two passes of the env loader.
- `teamai uninstall` removes the rules, skills and agents directories it emptied, so a project no longer keeps an empty `.claude/rules` after a workspace uninstall. A directory that still holds anything of yours, an empty folder included, stays, and so does the tool's own directory.

### 💥 Breaking Changes

- **A default hook's parameters live in `params.yaml`, not in `HOOK.yaml`'s `with:`.** `hooks/teamai-friction-reminder/` and `hooks/teamai-mr-hint/` ship `params.yaml`, and a team folder holding only its own `params.yaml` keeps teamai's `HOOK.yaml` and texts. A key it leaves out keeps teamai's value. Pull refuses a team `HOOK.yaml` that still has `with:` and names `params.yaml`, and until the keys move there teamai's folder is in force, so move them before members upgrade (for [#1829](https://github.com/Tencent/teamai-cli/issues/1829)).
- **A team folder named like a teamai default holds only the files it changes.** `hooks/teamai-<x>/`, `rules/teamai-<x>/` and `workflows/teamai-<x>/` at the team root take every file they leave out, marker included, from teamai's default, and a file of the team's replaces teamai's of that name with its language variants. A lone `rules/teamai-recall/<x>.md`, which pull delivered as a rule of its own, is now part of teamai's recall rule. Have every member upgrade before you commit a folder that holds only some files: an older teamai reads `rules/teamai-recall/block.md` as an always-on rule of its own.
- **`TEAMAI_AGENT_DIR` is a reserved team env name.** It names an agent folder's own copy, so a team value for it is ignored and pull warns about it.
- **A skill can be one file, so a file under `skills/` can be a skill.** `skills/[<ns>/]<name>.md` whose frontmatter has a `description` is delivered as `<name>/SKILL.md`. Notes without one, such as `NOTES.md` or `README.md`, stay notes.
- **`teamai codebase --lint --json`, the `teamai-benchmark` workflow's `table` output and `teamai dashboard`'s `/api/workspaces` rename keys.** `assetGraph`, `assetCount` and the unresolved reason `no-asset` are `resourceGraph`, `resourceCount` and `no-resource`, `table.assets` is `table.resources`, and each `/api/workspaces` project reports `repoAnchor` instead of `projectAnchor`. A script or a team workflow that reads the old keys finds nothing there. Nothing teamai stores changes: benchmark records hold no such key, and session events keep their `projectAnchor` field.
- **A directory that holds a folder marker is one resource, and every file in it is that resource's.** A repo with `rules/onboarding/RULE.md` delivered it as the rule `onboarding/RULE`, and each other `.md` file there as a rule of its own; `rules/onboarding/` is now the rule folder `onboarding`, and pull removes the copies it delivered of those files and says so once. `workflows/release/WORKFLOW.yaml` was a workflow named `WORKFLOW` and is now the workflow folder `release`. `scorers/<name>/SCORER.md` and `agents/<name>/AGENT.md` are scorer and agent folders. To keep the files as they were, rename the marker, such as `git mv rules/onboarding/RULE.md rules/onboarding/overview.md` (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787), [#1791](https://github.com/Tencent/teamai-cli/issues/1791)).
- **Team env names `TEAMAI_WORKFLOW_DIR`, `TEAMAI_HOOK_DIR`, `TEAMAI_RULE_DIR` and `TEAMAI_MCP_DIR` are reserved.** Each names a folder's own copy, so a team value for one is ignored and pull warns about it. A team that already sets one renames it (for [#1787](https://github.com/Tencent/teamai-cli/issues/1787)).
- **The TodoWrite hint has no hook entry of its own.** It runs in the `PostToolUse` `*` entry, `Hook dispatch post-tool-use wildcard`. The `--matcher TodoWrite` entry is no longer installed, and the next pull removes it, from a project's team-only settings file too. A timeout a team set for it in `hooks/hooks.yaml` (`builtin.overrides` for `Hook dispatch post-tool-use TodoWrite`) now applies to nothing: remove it, or set the timeout on `Hook dispatch post-tool-use wildcard`, where it applies to every tool call. `teamai doctor` notes the ignored override and still passes. `builtin.disabled` with either key still turns the hint off. On Cursor, Codex and WorkBuddy the hint has the wildcard's 10 s timeout where its entry had 3 s (for [#1788](https://github.com/Tencent/teamai-cli/issues/1788)).
- **With recall off, the hooks record no recall adoption, cast or push no vote, and give no `TodoWrite` reminder.** `recall-attribution`, `votes-sync`, `votes-push` and the `TodoWrite` reminder read the same switch as `teamai recall status`: `TEAMAI_RECALL_DISABLED=1`, then the member's `recallEnabled`, then the team's `sharing.recall.enabled`, which is off by default. They used to check only the variable, so a team that never turned recall on still collected votes, and its agents were told to use a `teamai-recall` agent pull had removed; it now collects none and gets no such reminder. `teamai recall enable` and `disable` take effect at the next hook event (for [#1788](https://github.com/Tencent/teamai-cli/issues/1788)).
- **WorkBuddy's user-scope rules, team instructions, agents and MCP file go to the data root of the app that launched last, not to the one whose directory exists.** A pull used to hold those surfaces unless `~/.workbuddy/` was there; on a machine where `.workbuddy-ai/` launched last it delivered the skill and held the rest, and where both roots exist it wrote to `~/.workbuddy/` even when that was the other product's leftover. `.workbuddy/` is WorkBuddy's data root and `.workbuddy-ai/` is WorkBuddy AI's — a separate install with its own executable and update channel — and uninstalling either leaves its root behind, so presence named the wrong one. Each root records its launch in `last-launch.json`, the newer record names the live app, and `teamai doctor` takes that root as the install proof. Project scope still moves skills only, a team's `userScope` override keeps the destination it names, `settings.json` and hooks stay in `.workbuddy/`, and an install with no record on either side keeps the old rule, where a present `.workbuddy-ai/` wins (for [#1273](https://github.com/Tencent/teamai-cli/issues/1273)).
- **`teamai doctor` exits 0 when `hooks/list` answers with a config error for the cwd.** It reports the Codex error (for example an MCP server entry Codex rejects) as a note, where it used to exit 1 and fail "Codex trusts the teamai hooks" with every hook listed as `not loaded`. Codex returns no hooks and an `errors` list in that case, which says nothing about trust, so a CI job that read that exit 1 now sees 0 (for [#1748](https://github.com/Tencent/teamai-cli/issues/1748)).
- **`teamai remove` exits 1 when it removes nothing, and the `roles` and `projects` edits exit 1 when their branch reaches no pull request.** A refusal covers an unsupported resource type, a call with no name, and a name no file matches; a failure covers a handler that deleted no file, a push that failed, and a branch pushed without the pull request that reviews the removal. All of them printed the reason and then exited 0, so a script or a CI job read a refusal, or a removal that never reached the team, as done. A provider that reaches only git, and a checkout whose `repo` and remote both name no hosted repository, open no pull request at all, so those cases stay 0.
- **GitHub `teamai import --from-mr` exits 1 when a full 100-commit `gh pr view` result cannot be completed through `gh api` or the REST fallback.** It previously exited 0 and extracted a learning from only the first 100 commit headlines. A failed import now starts no AI extraction and writes no learning for that PR; scripts must handle the non-zero exit and retry after fixing access or request failures. A complete import still exits 0 (for [#1744](https://github.com/Tencent/teamai-cli/pull/1744)).
- **`teamai-share-session` and `teamai-share-learnings` no longer take `judge`.** They take the judging offers of the driver that runs them. A team copy that declares or passes `judge` fails to parse until it drops it (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **Labels decided by a stage carry judge kind `stage`.** teamai 0.29.0 and earlier skip those label lines (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **A run can carry `awaits`, and an archived pass of a fan-out item its `item`.** An older teamai refuses to claim a published run that carries either, so upgrade every install that claims a team's runs together (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **`teamai benchmark run` refuses a suite whose judge cannot run here.** A scorer's judge tool, its `tool` else the suite's `defaults.tool`, must be on the machine, and its model alias must name a model for that tool, or start answers `scoring_unavailable` or `judge_model_unavailable` before any trial runs. A scorer name with `:` is refused in a suite as in a task (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- **Benchmark plans and run records are version 2.** A run an older teamai started is not resumed (`benchmark_plan_outdated`, start it again with `teamai benchmark run <suite>`). Version 1 records still show on the dashboard, but `--fail-on-regression` and the dashboard's pooled rates compare only runs of one version, so the first run after upgrading has nothing to compare with. A suite's pass rates can move with the upgrade too: `teamai-benchmark` now judges a trial's suite scorers that share a judge tool, model and stages in one batched call, and the default `teamai-correctness` rubric judges success criteria from the task and the diff, not the transcript (for [#1793](https://github.com/Tencent/teamai-cli/issues/1793)).
- **A team's own `teamai-benchmark.yaml` judges a trial only with `subjects` and `score` steps.** teamai's workflow added them after `trials`; copy them into yours, or its trials that need a judge end `unscored`. To take `--task`, `--arm` or `--fail-on-regression`, it declares the `tasks`, `arms` and `fail_on_regression` inputs and carries the `regression` step, as teamai's does (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **`teamai score` is refused inside an agent session.** `teamai score --run`, `--session` or `--team-session`, a hand label included, answers `invoke_denied` there and names the line the person runs in their own terminal. To score its own session, an agent runs `teamai-share-session` (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **`teamai score --run --queue` is removed.** Pass `--driver none`, which starts the `teamai-score` run and leaves it to any driver. `teamai score --run`, `--session` and `--team-session` exit 1 with the code of a scorer left without a label, such as `judge_pending`. `teamai score --run --scorer <name>` takes only a scorer a step of the run lists, read at the team revision the run started from, and answers `scorer_not_found` for any other, which it read from the scorer cache before (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **A driver of your own judges a scored pass by driving the `teamai-score` run that `workflow report` or `workflow next` lists in `started`.** Its judge step is a confined prompt, given only to a driver that declares `can.confined` offers and reports `confined` (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **`teamai score` refuses a scorer name beside a scorer file.** `teamai score --scorer ./draft.md --scorer <name>` answers `invalid_arguments`: a scorer file is only tried, and a named scorer is labelled by a `teamai-score` run, so score them in separate commands. Before, the named scorer's label was stored without a run (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **`teamai score --next`, `--lease`, `--submit`, `--json` and `--stdin` are removed, with judge leases.** A driver judges a pass or a session by driving its `teamai-score` run with `teamai workflow next` and `report`: a pass's run comes in `started`, and `teamai score --session <id> --scorer <name> --driver none` starts a session's (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **A team workflow that runs `teamai-share-session` as a step passes `demand`.** `teamai-share-session` declares `demand: auto | named` and passes it to `teamai-score`: `named` when a person or an agent asks for the session, so every scorer judges it, `auto` from `teamai-finished-sessions`, which samples it and keeps to `daily_limit`. `teamai-share-learnings` passes `named`, and describe proposes it. Pull refuses a team workflow that passes no `demand`, naming the values it takes, and a team `teamai-share-session` declares it too (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **Finished sessions are archived and judged by `teamai-finished-sessions`, a default workflow a team can replace.** A session start's pull starts it in each scope that judges or archives attended sessions automatically, and drives it in a detached process; `teamai score --drain` starts and drives it too. It lists the finished sessions with `teamai session list --finished`, runs `teamai-share-session` for each, then starts `teamai-score` again for each pass and session whose judging lapsed (`teamai score subjects --lapsed`), so a member's session start also rescores the lapsed workflow passes of that data home. A team file of that name changes `--idle` or the run's `timeout`. A person may start it with other inputs, such as `--inputs '{"publish":"never","scorers":["review-quality"]}'`; a run the CLI or an agent started lists sessions only as the policies say (`policy_override_refused`). The hidden `teamai score-sessions` command is removed (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **A session's lapsed judging is started again, until the fourth lapse.** Before, a lapse closed a session for automatic judging. It starts again with the scorers its marks hold, unsampled: a scorer someone named is judged again, and is never refused by `daily_limit`; a scorer the session policy would add now is not. Each start counts toward `daily_limit`, and each session a run launches counts once, a batch of scorers on it once too. `teamai score --drain` keeps its exit codes and its lines, says `teamai workflow next` where it said `score --next` (for [#1670](https://github.com/Tencent/teamai-cli/issues/1670)).
- **An HTTP agent access token (`sk-`) is enrolled for one agent at a time.** `teamai init --http --token sk-<key> --agent claude,codebuddy`, or `--token` with no `--agent` on a machine whose endpoint already holds tokens for several agents, is refused with `An access token works for one agent only. Re-run with --agent <tool> naming the agent it is for`: the backend binds an access token to the first agent instance that reports with it, so one shared by several agents left all but the first at 401 while this machine still reported success. Run `init --http` (or `add-http`) once per tool, with `--agent <tool>` and that tool's own token; each agent then keeps its own, and an agent with no token of its own falls back to the shared token this machine already had. Members who set up several tools with one `sk-` token in a single `init` have to run it once per tool. A user token (`hk-`) still works for every agent: it stays shared, with any number of `--agent`, and each agent named with `--agent` drops a token of its own so it reports with the shared one.
- **Sessions are archived on teamai-reports on every git-kind team.** `teamai session push`, `session migrate` and `workflow publish --sessions` archive there, as self mode already did. Members on 0.28.0 or earlier do not list, search or resume sessions archived there, and their `workflow resume` does not restore step sessions archived there, until they upgrade. Sessions archived on the default branch before stay readable to both (for [#1385](https://github.com/Tencent/teamai-cli/issues/1385)).
- **Unattended runs now publish and score their sessions by default.** In CI, on a cloud VM or in a hosted job (`CI` or `TEAMAI_MODE=unattended`), `teamai score --drain`, which the local driver runs at the end of a run and every other driver runs before it ends, archives to teamai-reports, scrubbed: the captured sessions of this machine recorded as unattended, and the step sessions of the workflow runs driven here. Every scorer with `sessions: true` judges a sample of those captured sessions, within `daily_limit`. To keep the old behavior, set `unattended: off`: `sessions: { publish: { unattended: off } }` in `teamai.yaml` and `sessions: { unattended: off }` in `scorers/scoring.yaml` (for [#1385](https://github.com/Tencent/teamai-cli/issues/1385)).
- **`teamai import --dir` names a checkout with an `origin` after its remote.** Its evidence goes to `teamwiki/evidence/code/<provider>__<owner>__<repo>/`, the slug `--from-repo` and `teamai ci extract-mr` use, instead of the directory name, so two checkouts named `svc` no longer overwrite each other. Evidence of the same repo under the directory name, including what the checkout published before it had an `origin`, moves there; directory-named evidence that names no repository stays, with a warning. Once the old name holds no evidence, a role or project whose `resources.wiki` lists it is named in a warning: change the entry to the slug the import prints as `project:`. An import over evidence that another repository or another directory of the same repository published, a checkout without an origin over a repository's evidence, and a checkout with an origin over the evidence of another checkout without one, now fail instead of replacing it, and `--skip-enrich` keeps the AI-written components. A checkout without an `origin` whose directory name already holds another such checkout's evidence, or evidence that names no source, is published under `<name>-<hash8>` with a warning, and the import (and `--dry-run`) prints that slug as `project:`. That includes a team's own evidence, written by 0.28.0 or earlier, of a checkout without an `origin` or of a directory outside git: its next import publishes a suffixed copy beside `<name>/` instead of updating it. Move the curated docs you want to keep from `<name>/` to the printed slug, remove `<name>/`, and change any `resources.wiki` entry naming `<name>` to that slug (for [#1422](https://github.com/Tencent/teamai-cli/issues/1422)).
- **An agent session starts only a workflow that allows it.** Inside an agent session (an agent's session variable such as `CLAUDE_CODE_SESSION_ID` is set), `teamai workflow start` of a workflow without `invoke`, or with `invoke: deny`, answers `invoke_denied` with every driver, and an `invoke: ask` workflow needs `--confirmed` with every driver, and is refused (`unattended_denied`) in an unattended run even with it. `workflow resume`, `next --takeover` and a `--json` claim with `next` refuse the same way, except for the session that drives the run. `CI` exempts nothing. Set `invoke: allow` or `ask` on the workflows agents start. A CI job sets no session variable and is unaffected (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- **No workflow run starts or is driven from inside a workflow step.** The local driver now sets `TEAMAI_WORKFLOW_ATTEMPT` for the commands it runs, the tools of its prompt steps and setup. Every `teamai workflow` command that changes a run, `respond` included, answers `nested_workflow` there. `workflow start` also answers it in a workflow worktree and on a `teamai/<run>/...` branch. To run another workflow as part of a run, add it as a `workflow` step (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- **An answer sent from inside an agent session counts as the agent's.** `teamai workflow respond --json` with a driver identity, and an answer typed in a terminal, record `agent: true` when the process has one of those variables, and a required approval refuses them with `agent_in_path`. So does a `teamai dashboard` started inside an agent session. The variables are evidence, not attestation: the person answers a required approval from their own terminal or the dashboard (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- **Upgrade every install that publishes or resumes workflow runs.** A run this version publishes records its business repository, and its offer while it runs. teamai before this version answers `snapshot_unsupported` ("Update teamai and try again") on `workflow resume` and `--claim` of such a run, even of a run it published itself once a newer install took it over. Runs an older teamai published are not offered: resume them by id, or publish them again after upgrading to offer them (for [#1390](https://github.com/Tencent/teamai-cli/issues/1390)).
- teamai before 0.28.0 answers `driver.can.env: "commands"` with `invalid_json`. An external driver checks the CLI version before it sends `"commands"` (for [#1086](https://github.com/Tencent/teamai-cli/issues/1086)).
- **User-scope env no longer loads inside a project unless the project inherits the user scope.** Set `inheritUserScope: true` (`teamai init <repo> --inherit-user-scope`) in a project that needs the user scope's variables; its secrets stay out (#1018).
- `teamai codebase --extract` is removed, with its `--incremental` and `--max-files`: it wrote a second `teamwiki/` into the source repo, which recall never read. Use `teamai import --dir <repo>` (`--incremental` to re-extract only what changed), and `--output <dir>` to keep the result in `<dir>/teamwiki/` instead of the team repo. `teamai codebase --lint`, `--reconcile`, `--deep-enrich` and `--status` read the same teamwiki the import wrote.
- `teamai import --from-repo`, `--from-repo-list` and `--from-org` with `--output <dir>` now write `<dir>/teamwiki/`, as `--dir` and `teamai codebase` always did, instead of a `teamwiki/` beside `<dir>`; they no longer also rebuild or push the team repo. Without `--output`, an import now fails when teamai is not initialized, instead of writing to `./.teamai/team-repo/teamwiki/`.
- `teamai ci extract-mr --mode write` must run in the merged source checkout with `--team-repo` outside it (see `examples/ci/`); a team repo cloned inside the checkout skips the teamwiki update.
- **Upgrade every member together: team instructions leave the shared `AGENTS.md`.** `teamai pull` no longer writes the culture, `claudemd/` and recall blocks into the project's `AGENTS.md`, `~/AGENTS.md`, `~/.agents/AGENTS.md` or another tool's file, since members with different roles resolve different `claudemd/` selections and the shared file ended up holding whoever pulled last. Each installed tool gets them in its own file or session hook: Claude Code in `.claude/rules/teamai-context.md` (project) and `~/.claude/CLAUDE.md` (user); Cursor in `teamai-context.mdc` under `.cursor/rules` and `~/.cursor/rules`; CodeBuddy and WorkBuddy in one `.codebuddy/rules/teamai-context.md`, and WorkBuddy in `~/.workbuddy/rules/teamai-context.md`; OpenCode in `.opencode/teamai-context.md` and `~/.config/opencode/teamai-context.md`, listed in its `instructions`; Oh My Pi in `~/.omp/agent/RULES.md` and, in a project, through teamai's OMP extension; Pi through teamai's Pi extension in a project; Hermes in `$HERMES_HOME/SOUL.md` and, in a project, through a Hermes plugin teamai installs and enables. Copilot keeps `.github/copilot-instructions.md`. The first pull after updating removes the blocks earlier releases left in `AGENTS.md`, `~/AGENTS.md`, `.claude/CLAUDE.md`, `.codebuddy/CODEBUDDY.md`, `.omp/AGENTS.md`, `~/.omp/agent/AGENTS.md` and a moved tool's `claudemd` from the team's `toolPaths`, keeps everything else in those files, and names each file it changes; a block with a missing or repeated marker is left with a warning. A member still on an older release writes the blocks back into the shared files, so have everyone update. Pull writes only for installed tools, rewrites nothing that is current, removes the recall block when recall is disabled, and `--dry-run` lists the files it would change. Hermes skips project instructions over 4,000 characters, which pull and `teamai doctor` report. `teamai doctor` checks that each tool can load its instructions. A team `toolPaths` entry without `rules` keeps its configured `claudemd` for Claude Code, Cursor, CodeBuddy and WorkBuddy, and an entry with only `claudemd` is still delivered to. A team rule named `teamai-context` is not delivered, since it would land on teamai's own file, and a copy an earlier release delivered is removed unless the member changed it; neither a tombstone of that rule nor a namespaced placement of it reaches teamai's file. The HTTP local agent strips the old blocks of the tools a prompt reached, probes each tool as pull does, and its project prompts reach Pi, Oh My Pi and Hermes through their extension or plugin and the Codex family through its session hooks. It acks a prompt as failed, with the reason, when it reaches no tool: a target file teamai did not write, an extension or plugin that is missing, or text over Hermes' 4,000-character section. OpenCode counts `~/.claude/CLAUDE.md` as its fallback while that file holds teamai blocks, also from an excluded Claude Code, and pull warns when nothing keeps them current. A Hermes plugin named `teamai-instructions` or an Oh My Pi `teamai-hooks.ts` that teamai did not write is left alone, and a file CodeBuddy and WorkBuddy share gets the `teamai-recall` subagent block only when both have the subagent. teamai does not change `.gitignore`, `.git/info/exclude` or the index; a team that tracks a generated file such as `.github/copilot-instructions.md` still commits one member's selection. A project uninstall keeps the global Pi, Oh My Pi and Hermes adapters and Codex's user hooks while another install on the machine may run that tool, and names them; `teamai hooks remove` removes them (for [#945](https://github.com/Tencent/teamai-cli/issues/945), [#1825](https://github.com/Tencent/teamai-cli/issues/1825)).
- An env variable, hook or MCP server with a key its schema does not know, such as a misspelled `role:` or a hand-added `notes:`, is no longer delivered to anyone: the key used to be dropped silently, so a misspelled restriction shipped the entry to every member. `teamai pull`, the list commands, `teamai status` and `teamai doctor` name the file, the entry and the key. `teamai env add` also warns when it updates a variable carrying the unknown key; it, `teamai env remove` and `teamai remove mcp` keep the key when they rewrite the file. A key that a later version adds to these entries is unknown to this one too, so an entry that uses it is not delivered to a member still on this version: upgrade every member before the team uses a new entry key, as for a new `resources:` key (for [#822](https://github.com/Tencent/teamai-cli/issues/822)).
- `manifest/projects.yaml` and `manifest/roles.yaml` now reject a resource namespace that is not a single path segment, as a project id already had to be (the id keeps its own narrower ASCII rule). A namespace becomes a directory component (`skills/<namespace>/`, `agents/<namespace>/`, `learnings/<namespace>/`), so `../evil`, `a/b`, `C:evil`, a bare `..`, any name with a trailing `.` or space — which Win32 strips, making `.. ` arrive as `..` and `frontend.` as `frontend` — and a Windows device name such as `CON` or `COM1` under `resources:` no longer parse; the error names the offending entry. Nothing else is rejected: a namespace that is a plain directory name still parses, non-ASCII names and names with a space included. A manifest that fails to parse now reports the offending entry on one line (`Invalid projects manifest: projects.0.resources.skills.1: ...`) instead of dumping a raw validation object. Two namespaces of one resource type that differ only by case (`frontend`, `Frontend`) are rejected too, within a manifest and between the two, since they name one directory on Windows and macOS. A manifest that ships any of these — a device name, a trailing `.`, a case-only pair — parsed before and fails every pull now; rename the directory and the entry together.
- **Upgrade every member before a team declares a new axis.** `resources:` in `manifest/roles.yaml` and `manifest/projects.yaml` accepts `env`, `hooks`, `mcp`, `models`, `docs` and `wiki`, but teamai 0.25.0 and the 0.26.0 betas reject a `resources:` key they do not know, so a team that declares one breaks pull for every member still on those versions. From this version on, an unknown `resources:` key prints one warning naming the role or project and the key, and the scope syncs as if the key were absent; `teamai roles` and `teamai projects` keep the key when they save the manifest. `teamai roles|projects add/update --namespaces` never write the new keys, so nothing declares them until an admin does by hand (for [#707](https://github.com/Tencent/teamai-cli/issues/707); `wiki` added for [#912](https://github.com/Tencent/teamai-cli/issues/912)).
- Per-entry scoping of env variables, hooks and MCP servers gives way to namespace files (see Features). `projects:` on an `env/env.yaml` variable, a `hooks/hooks.yaml` hook or an `mcp/mcp.yaml` server, and `roles:` on an env variable, existed only in the 0.26.0 betas and are removed: such an entry now reaches nobody, and pull, the list commands and status warn with the namespace file to move it to, one per listed id, so a project-only value never falls through to the whole team. `teamai env add` also warns when it updates an existing variable carrying either removed key, and preserves the key. `roles:` on hooks and MCP servers, which 0.25.0 shipped, is deprecated: it keeps filtering for one more minor release as 0.25.0 did, a name repeated in one file under different `roles:` included, pull warns once per run and `teamai doctor` has a check, both naming every target file. There is no automatic migration; move each entry into the file the warning names and drop the key. A member with no role in a team with `roles.yaml` received every `roles:`-scoped hook and server; once they move into `hooks/<ns>/` or `mcp/<ns>/`, that member no longer does (for [#707](https://github.com/Tencent/teamai-cli/issues/707)).
- Each tool reads only its own `tool_extras.<tool>` from a YAML agent. Qoder, Qoder CN, ZCode and OMP used to receive `tool_extras.claude` and ignore their own key, which `teamai push` wrote their edits to, so an edit never reached them; a team that relied on Claude extras reaching these tools moves those fields to `tool_extras.qoder`, `tool_extras.qoder-cn`, `tool_extras.zcode` or `tool_extras.omp`. tclaude and tcodex read `tool_extras.tclaude` and `tool_extras.tcodex` and fill the fields those lack from `tool_extras.claude` and `tool_extras.codex`, and `teamai push` writes their edits to their own key instead of the Claude or Codex one. The first ordinary pull after updating re-renders a copy an older CLI wrote this way when that CLI recorded delivering it and the member has not changed it since; any other copy is left as it is until the team next changes the agent (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- **Upgrade every member before a team introduces model aliases.** An older CLI ignores `models/aliases.yaml` and writes `model: strong` into every tool as is, a model no tool knows, and its `teamai push` reads a model changed in a deployed copy as an edit, so it can replace `model: strong` in the team's agent with a concrete model such as `opus`. Have everyone update first, then add `models/aliases.yaml` and move agents to an alias. TeamAI does not check versions; the first ordinary pull after a member updates replaces a literal `model: strong` with the resolved model (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- **A single-repo (`kind: self`) team keeps one `teamai-reports` and one `teamai-learnings` checkout per repository, in its project partition (`~/.teamai/projects/<slug>/side-branches/`), for the user scope too.** The first command after the upgrade removes the user-scope checkouts in `~/.teamai/reports-wt` and `~/.teamai/learnings-wt`, and a project-scope checkout an older install left at the partition root. Their commits stay on the branch; a checkout with uncommitted changes is kept and named. teamai 0.28.0 run on the same machine afterwards cannot publish reports or learnings from either scope; they stay queued locally (`~/.teamai/user-usage.jsonl`, the partition's `usage.jsonl`, and the pending-learnings queues) until an upgraded pull sends them (for [#1443](https://github.com/Tencent/teamai-cli/issues/1443)).
- **`teamai import --resume` is gone.** An import's review is part of its workflow run: continue a stopped import with `teamai workflow resume <run>`, which the import prints when it starts. `--resume` exits 1 and says so (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- **Imports and maintenance exit 1 where they used to exit 0.** A file `import --from-tools`, `--from-claude` or `--from-iwiki` cannot classify fails the import and writes nothing, and `recall maintenance --update-quality` exits 1 when an entry could not be drafted (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- **`import --from-claude` (now `--from-tools`) writes each accepted item by its type** into `rules/`, `docs/` or `learnings/`, where every item used to go to `learnings/` (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- **The votes-judge Stop hook is removed.** Adoption is judged by the `recall_adoption` scorer instead. `TEAMAI_UPVOTE_JUDGE=1` still works, read as `scoring: { recall_adoption: true, sessions: { attended: auto } }` for each key the member config leaves unset, and `teamai doctor` names it (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- **Confidence rates adoption among the sessions that recalled a doc.** Reads rate every recalling session and a judge's verdicts the rest, so a team's existing confidence values, and the learnings `recall promote` and `--archive` pick from them, change after the first sync (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- **A driver of your own may send `queued` to `workflow next`, `report` and `respond --json`.** The step timeout of each listed attempt then counts from that call, and the answer gives each its new deadline in `deadlines`. A command step that exits non-zero, other than 65, now fails `command_failed` (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).
- **`teamai benchmark run` and `teamai self-improvement run` follow `workflows.driver`** when `--driver` is not given, where they always ran on the local driver (for [#1589](https://github.com/Tencent/teamai-cli/issues/1589)).

### ✨ Features

- `teamai import --from-mr` and `teamai ci extract-mr` read the MR's review threads into the extraction: GitLab discussions, GitHub review comments, reviews and conversation comments, and TGit notes, without system notes or teamai's own CI comments. The threads get a section of the prompt with its own size budget, each with the file and line it is anchored to, whether it is resolved, and its notes marked as the MR author's or a reviewer's; threads with a reply come first, a long thread is shortened to its first and last notes, and the model is told that a decision in a resolved thread outweighs a restatement of the diff. A failure to read the threads warns and extracts without them. `--no-discussions` keeps the previous behaviour. With `language: en` in `teamai.yaml` the learning is written in English, with English headings; otherwise it stays Chinese (for [#1187](https://github.com/Tencent/teamai-cli/issues/1187)).
- A tool without the `teamai-recall` subagent (Pi, Hermes, OpenClaw) now gets a recall block too, which tells the agent to run `teamai recall "<keywords>"` itself before code, debugging or design work, with the same skip conditions as the subagent block. It shares the subagent block's markers, so `recall disable`, uninstall and doctor treat both alike. Pi's README row now shows ✓ for learnings, codebase and teamwiki (for [#945](https://github.com/Tencent/teamai-cli/issues/945)).
- A YAML agent can set `model: strong`, `model: fast`, or an alias the team defines in an optional `models/aliases.yaml`, which maps each alias per tool to that tool's own model value and an optional effort. `teamai pull` writes the mapped model into every tool's agent file, and the effort into that tool's own field: `effort` for Claude, claude-internal, tclaude, CodeBuddy, Qoder and Qoder CN, `model_reasoning_effort` for Codex, codex-internal and tcodex, `variant` for OpenCode. Cursor receives its model string as written, so its bracket form (`claude-opus-5[effort=high]`) carries the effort; Copilot receives the first entry as one model string. Copilot, Cursor, Kiro, WorkBuddy, JoyCode, ZCode and OMP get no effort field: an effort mapped for them is dropped, and pull warns once, naming the alias and the tool. The `-internal` and `t` variants use the `claude` or `codex` entry and Qoder CN the `qoder` entry unless the alias has their own key; no other tool inherits one. A tool the alias does not map, or any tool when the team has no aliases file, gets no `model` field and runs on its default, never a literal `strong`. `tool_extras.<tool>.model` skips the alias for that tool, and an extras effort alone overrides the alias's effort. A `model` that is not a string now makes the agent fail to parse; a legacy `.md` agent whose `model` is an alias is copied as is with a warning. While `models/aliases.yaml` cannot be read, pull holds every agent that sets a `model`, since the file may define any name, and push skips them. Pull records the model each agent copy received, so an ordinary pull applies a changed resolution even when the team repo has not moved, which fixes an agent an older CLI wrote with `model: strong` as is, and delivers a copy that is missing; a copy the member edited is kept, and that pull names it with how to take the new model. Pull warns when an alias an agent resolved through is removed, also where the alias gave a tool no model field (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- A member overrides a team model alias on their own machine in `~/.teamai/models/aliases.yaml`, in the same `aliases:` shape. An entry replaces the team's whole entry for that tool, effort included, and `~` or `default` gives the tool no model field and no effort; only `tool_extras.<tool>.model` wins over it. Keys are `strong`, `fast` or an alias the team defines, so a member can map `strong` before the team has an aliases file, and any other name has no effect. The file applies in every scope and to every team using that alias name, and an ordinary pull applies an edit to it. While it cannot be read, pull holds the agents whose `model` is an alias, naming the file, and push skips them; since the file can make no name an alias, agents with a concrete model are delivered and pushed as usual. In the team file, `default` is written as a model value and `~` is an error. When pull keeps an edited copy whose deployed version changed, it now says `the version teamai would deploy there ... has changed since` instead of blaming the team, since the change may be the member's override (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- On a tool switched with `teamai models switch`, an agent whose `model` is an alias no longer sends an account model to the gateway: Claude keeps a resolved `opus`, `sonnet` or `haiku`, which the switch routes to gateway models, and drops any other model; Codex, OpenCode, CodeBuddy and WorkBuddy get no `model` field, so they use their native inheritance (for Codex, `[agents].default_subagent_model` or the parent session's model), not the profile's model. No switched tool gets an effort, the alias's or one set in `tool_extras.<tool>`, unless `tool_extras.<tool>` also pins a model. `tool_extras.<tool>.model`, a concrete `model` and a member's `~`/`default` are unchanged, and claude-internal, tclaude, codex-internal and tcodex are never treated as switched. A tool counts as switched only while its live settings path matches the recorded switch and still holds what TeamAI wrote, the checks `models restore` makes, so a stale record for another `CODEX_HOME` or `CLAUDE_CONFIG_DIR` has no effect. An ordinary pull after `models switch` or `models restore` rewrites the affected agents. While the switch records or a switched tool's settings cannot be read, pull holds alias agents in the tools concerned and says why (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- `teamai push` keeps model aliases intact. For an agent whose `model` is an alias, a copy whose model and effort match what the last pull wrote or what a pull would write now is unedited, so pushing before pulling an alias change reports nothing. Push never proposes a concrete `model` over the alias and never writes the alias's effort into `tool_extras`, so adding an unrelated field no longer pins the effort. A hand-edited model or effort is reported as drift and left out, in `--dry-run` too, with where to make the change instead: the member's override file, the team's `models/aliases.yaml`, or `teamai models restore --agent <tool>` for a switched tool; the agent's other edits still push, and editing two tools no longer skips the agent over their different models. Writing an alias name in a deployed copy proposes `model: <alias>`. A new agent pushed from a tool's directory keeps its literal model. Push's warning about a kept copy whose deployed version changed now says `The version teamai would deploy at <path> ... has changed` instead of blaming the team, and for an agent it ignores a change of the model resolution alone, which push does not replace (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- A broken model aliases file never changes anyone's models. A structural error in `models/aliases.yaml` or `~/.teamai/models/aliases.yaml` (YAML that does not parse, a wrong type, a bad alias name, an effort without a model, `~` in the team file, top-level keys but no `aliases:`, such as a misspelled `alias:`) makes `teamai pull` keep every agent with a `model` as deployed, deploy none of them anew and leave their recorded models alone, with a warning naming the file, and once the file is fixed an ordinary pull delivers them, including ones it never deployed and team changes that arrived meanwhile (a pull that holds an agent, on an unchanged team repo too, says so and does not count the team revision as synced, so the next one syncs in full, and sends no `pull` webhook; `teamai pull --dry-run` names the agents it would hold); `teamai push` skips those agents with the reason and pushes the rest. While it lasts, inactive-namespace cleanup leaves the root agent a held namespace agent replaces in place. A tool key teamai does not know, an option field other than `model` and `effort`, and an alias named like a tool's own model alias (`opus`, `sonnet`, `haiku`, `fable`, `inherit`, `default`, `auto`, `lite`) are dropped with a warning and the rest of the file applies; `gateways` inside an alias is ignored silently. Pull now prints an aliases warning only when it delivers an agent that uses that alias, for a tool entry only to that tool, instead of on every pull (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- Model aliases can be scoped: `models/<ns>/aliases.yaml`, read where `<ns>` is active in `resources.models`, replaces the root alias of the same name whole for members with that namespace active. The same alias in two active namespaces holds agents with a `model` field, naming both files, as a structural error does. A name defined in any aliases file of the team repo, active or not, is an alias, so an agent whose alias only an inactive namespace defines gets no `model` field instead of the name written literally, and a member's local entry for it applies. Pull warns once per such alias, naming its files, and says to activate the namespace or, if the name was meant as a concrete model such as `gpt-5-codex`, to rename the alias; a structural error in any of these files holds alias agents too. Pull records which file each agent copy's model came from, and pull warnings and push drift name that file. `teamai doctor` notes an alias that agents you receive use when a namespace not active for you defines it (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- `teamai doctor` shows how each agent's model alias resolved: per agent that uses an alias and per installed tool, the model and effort the tool receives and the step that decided it (`extras`, `switched`, `local`, `team`, `default`) with its source file, as notes. A member's `~`/`default` reads `tool default (chosen in <path>)`, a Codex-family model without effort says the session's effort carries over, and a line names what the last pull deployed when that differs. Every aliases entry this CLI drops is a note too. A new failing check, `Agent model aliases can be resolved`, names the reason, file and held agents while a structural error in any aliases file, a namespace conflict or an unreadable switched tool's settings holds agents; it also runs after an interactive pull. `Every team agent reaches a tool` no longer counts held agents, and `Agents delivered to <tool>` lists a copy that only carries the previous resolution as `model changed since the last pull`, which a plain `teamai pull` fixes, so it does not fail the check. Pull now names the agents it holds for one reason in a single warning and leaves them out of `Synced N agents` (for [#830](https://github.com/Tencent/teamai-cli/issues/830)).
- Env variables, hooks and MCP servers are scoped the way skills and agents are. `env/<ns>/env.yaml`, `hooks/<ns>/hooks.yaml` and `mcp/<ns>/mcp.yaml` reach only members whose role or directory's project lists `<ns>` under `resources.env`, `resources.hooks` or `resources.mcp`; the root files still reach everyone. A namespace entry replaces the root entry of the same variable `key`, hook `id` or server `name`, whole: an MCP override carries its own `command`, `args`, `env` and `tools:`, and one without `tools:` reaches every tool. When a namespace stops being active the next pull, `Already synced` included, restores the root entries it overrode and removes the ones only it had; `env.sh` is rewritten even when `env/env.yaml` is missing or declares nothing, and MCP `${VAR}` reads the same resolved variables. `teamai env add` and `teamai env remove` take `--role <ns>` / `--project <id>` to edit a namespace file (`--role` warns when no role or project declares the namespace; neither edits a file that does not parse, and `--project` changes nothing when the team repo cannot be refreshed), `teamai push` picks up a change to any `env/<ns>/env.yaml`, and `teamai remove mcp <name>` removes from the root file when it defines the name, otherwise from the one namespace file that does, asking for `--role` / `--project` only when several do, and removing nothing by a bare name the root file does not define while an MCP file does not parse; a flag that names a file that does not parse says so instead of reporting the name as not found. `teamai env list`, `teamai mcp list`, `teamai hooks list` and `teamai list <env|hooks|mcp> --source repo` show each entry's namespace and whether it overrides the root, and `teamai status` and `teamai doctor` count per namespace. A hooks or MCP file that cannot be resolved makes `teamai hooks inject` and `teamai mcp inject` exit 1 instead of reporting success, and hooks or model profiles that cannot be resolved fail `teamai doctor`'s `Team hooks can be resolved` or `Team model profiles can be resolved`, where `teamai status` points. A declared namespace matches its directory case-folded, as docs namespaces do, so `env/Checkout/` serves `env: [checkout]` on Linux too, and `--role` / `--project` write into that directory. So a checkout project can point `API_BASE` or a shared MCP server at its own backend under the same name (for [#707](https://github.com/Tencent/teamai-cli/issues/707)).
- An item in an active namespace replaces the root item of the same name for skills, agents, rules and CLAUDE.md fragments too, so contradictory versions are no longer delivered side by side. An agent in `agents/<ns>/` replaces the root agent of the same stem instead of failing the pull, and deactivating the namespace brings the root agent back; a root file of the same stem no longer withdraws a placement record. `rules/<ns>/<name>.md` replaces `rules/<name>.md`, in Hermes' `SOUL.md` block too; deeper paths replace nothing. In the rule directories shared with a member's own rules (JoyCode, OMP, Pi, Copilot), the replaced root copy is removed while it is what teamai delivered, now or at the last pull, and an edited copy is kept and named on each pull. `claudemd/<ns>/<name>.md` replaces `claudemd/<name>.md` in the managed block. A root skill received through a tag is replaced by an active namespace skill of the same name; root skills are still not delivered by default in role or project mode, and among tag matches the root skill wins over one in an inactive namespace. Installing a skill removes the files that another team version of it has and the new one lacks, when they match that version byte for byte, so switching between versions leaves nothing of the other behind, while a file you added or edited stays; one at a path another version has is named on each pull. `teamai push` writes an edit of a replacing item back to its namespace and never to the root, and the skills push scan covers project namespaces as well as role ones. `teamai recall` indexes the skills and rules you receive rather than every one in the repo, so a replaced root rule or a rule of an inactive namespace is not returned. Two namespace rules or CLAUDE.md files of one name are both delivered, since each keeps its own place. A replacement that cannot be used replaces nothing: a skill directory without `SKILL.md` is not delivered (pull names it), and while an agent file does not parse the agent it would replace stays installed. `teamai doctor` lists every replacement as a note, in `--json` under `notes`; without roles or projects nothing changes, and the notes list each name the team repo defines more than once. Keep content a project may override at the root: a namespace item never gives way, so a rule in `rules/common/` is delivered beside a project's rule of the same name (for [#707](https://github.com/Tencent/teamai-cli/issues/707)).
- `docs/<ns>/` can be scoped: once any role or project lists `<ns>` under `resources.docs`, those docs reach only the members who have that namespace active. A `docs/<dir>/` that no role or project lists stays shared, so existing subdirectories keep reaching everyone. When the namespace stops being active, the next pull removes the local copies that still match the team file byte for byte, now or in an earlier team commit, and keeps an edited one, naming it. The docs mirror of `sharing.docs.localDir` copies only the docs a member receives and never removes such an edited copy. `teamai recall` and `teamai doctor`'s `Team docs delivered` follow the same filter, and doctor does not report a kept copy as stale. `team-codebase` cannot be a docs namespace, since `docs/team-codebase/` is the legacy codebase output; a manifest that declares it fails to load (for [#707](https://github.com/Tencent/teamai-cli/issues/707)).
- Team model profiles can be scoped: `models/<ns>/models.yaml`, declared under `resources.models`, replaces the root profile of the same `id` for members with that namespace active. Agents switched to `team:<id>` follow the override on the next pull and return to the root profile when it deactivates; a profile that existed only in a namespace you left keeps your agent settings, and pull says it `is no longer active in your namespaces`. A stored team API key is bound to the profile `id` and the origin (scheme, host, port) of its `base_url`, so an override never sends your key to another gateway: when a profile moves to an origin you have no key for, pull leaves the agents switched to it alone and prints ``Run `teamai models switch team:<id>` to set a key for it.``, and the key for the first gateway is kept for when you leave the namespace. The same applies when the team moves the root profile to another origin, with or without roles and projects, so each member runs the switch once per new gateway. Model profiles exist only in the 0.26.0 betas, so no stable release is affected. A key stored by a beta is bound once, at the first command or pull that reads it: to the gateway TeamAI last wrote it into for your agents, or, if no agent was switched to that profile, to the root profile's current gateway. If the team moved the root profile to another origin since your agent was switched, pull leaves that agent alone and asks for the switch, rather than sending the old key to the new host. `teamai models list` shows the file each team profile comes from, and `teamai push` refuses any invalid models file (for [#707](https://github.com/Tencent/teamai-cli/issues/707)).
- Built-in skill content ships inside the npm package and is printed by the installed CLI: `teamai skill get <core|setup|wiki|share> [--full] [--all]`, `teamai skill path <name>` for the directory holding a skill's scripts, and `teamai skill list --json` for the catalog. Agents receive one file, `skills/teamai/SKILL.md`, a discovery stub that points at those commands, so what an agent reads always matches the CLI version it is running. `teamai pull` removes the `team-wiki-codebase`, `teamai-share-learnings` and `teamai/references/*.md` trees earlier releases copied into every agent directory, removing only files whose content a release shipped (an edited file, or a member's own skill under an old name, stays), archiving each removed file under `~/.teamai/removed-skills/<run>/…` first, and keeping any directory that holds a member's own file; `teamai uninstall` removes only the packaged files from CLI-owned skill directories by the same rule. `share` is served only while recall is on and the team source is writable (not a read-only HTTP one), and the end-of-session share reminder is withheld until then too. The served workflows are English; learning and knowledge-base documents are still written in Simplified Chinese, and an existing knowledge base keeps its file names and headings. The legacy names still resolve as aliases (for [#678](https://github.com/Tencent/teamai-cli/issues/678), [#730](https://github.com/Tencent/teamai-cli/issues/730)).

- `teamai doctor` now checks what landed for every resource, not only skills and docs. `Rules delivered to <tool>` and `Agents delivered to <tool>` ask the resource handler where an item lands — a rule's filename and content change per tool, an agent's destination comes from its render and its `targets:` — and compare a delivered rule with the bytes the handler renders for that tool, so a `.mdc` whose `globs` drifted from the team rule's `paths:` is reported rather than passing on the presence of its frontmatter keys. An agent is compared with the bytes its render produces, so a copy left behind by an older spec is reported rather than counted as delivered. `Every team agent reaches a tool` names an agent that renders for no installed tool, and is reported whenever a tool is installed to receive agents, including when no agent renders anywhere. Two tools do not read a rules directory and get a check each: `Team rules are active in opencode` fails when `opencode.json` stops listing the glob that makes the delivered `.md` files load at all, and `Team rules are inlined in Hermes SOUL.md` compares the managed block of `SOUL.md` with what the team rules inline to. `MCP servers delivered to <tool>` compares each server the team resolves for a tool with the entry in that tool's own config — the entry, not the name, since reconciliation leaves an entry teamai does not own alone, so an unrelated server under a team name holds the key while the team's definition never arrives — and names any the reconcile skipped with its reason, so an unresolved `${VAR}` is reported with the variable instead of being mentioned once during a pull and never again. An `mcp.yaml` that does not parse is reported as `Team MCP servers can be read` rather than read as a team shipping no MCP at all. `Env variables injected in shell profile` stops at the marker comment no longer: it checks that `env/env.yaml` parses and declares its variables under `variables:` (an explicit `variables: []` is an empty configuration and fails nothing), that each reached `env.sh` with the declared value — read back through the generator's own inverse, so a multiline value quoted across several lines is matched rather than reported stale — and that the injected block would actually load it. The two expensive registries, rules and agents, are built for `teamai doctor` only, so the checks at the end of a pull keep their budget (for [#624](https://github.com/Tencent/teamai-cli/issues/624)).
- A manual `teamai pull` ends by running the `teamai doctor` checks and printing each one that failed, with its fix. It prints nothing when they all pass, the exit code is unchanged, and the SessionStart hook path (`--silent`) and `--dry-run` run no checks, so session startup is untouched. Provider authentication checks are left to `teamai doctor`: the pull just used the provider. So is any check that pull already reported in its own words on that run — the queued-learnings warning is not immediately repeated as a check telling you to run the pull you just ran. A check the pull stayed silent about is still printed (for [#598](https://github.com/Tencent/teamai-cli/issues/598)).
- `teamai doctor` now checks what landed, not only the plumbing. `Skills delivered to <tool>` compares the skills your roles, tag subscriptions and exclusions resolve to against each installed tool's directory, reporting a skill that never arrived separately from one that arrived unreadable (`SKILL.md` missing, unparseable frontmatter, or a `name` that does not match the directory, which keeps the agent from discovering it). `Team docs delivered` does the same for the docs bundle against `sharing.docs.localDir`. `<tool> is installed` fails when `enabledAgents` lists a tool with no directory here, instead of skipping it silently, and reports an installed one as passing so `--json` carries an entry either way. Resolving a skill's destination without a team copy to compare against no longer warns about a Codex shared-directory conflict, so a read-only `doctor` stops reporting one for copies the pull treats as identical. The installed check asks the same resolver the sync uses, so OpenClaw is judged at its workspace directory rather than its tool root. `Team docs delivered` requires each expected document to be a readable file, not merely a name that exists. And a pull that found a scope locked by another process runs no checks at the end, since they would read a clone that process may have mid-write (for [#598](https://github.com/Tencent/teamai-cli/issues/598)).
- `teamai remove` accepts `--force` to skip its confirmation prompt, spelled the same way as `teamai uninstall --force`. Without a TTY the prompt answers itself with no, so this is the only way to remove a resource from a script or a test (for [#591](https://github.com/Tencent/teamai-cli/issues/591)).
- MCP servers in `mcp/mcp.yaml` and hooks in `hooks/hooks.yaml` accept an optional `roles:` list and ship only to members holding one of those roles; a role change removes the previous role's entries on the next pull, and `teamai mcp list` / `teamai hooks list` show the restriction (for [#563](https://github.com/Tencent/teamai-cli/issues/563)).
- Agents can be scoped by role or project: `agents/<namespace>/` ships only to members whose `roles.yaml` / `projects.yaml` entry lists that namespace under a new optional `agents:` key, and a role change removes the previous namespaces' agents on the next pull (for [#563](https://github.com/Tencent/teamai-cli/issues/563)).
- First-class Kiro support: skills, steering rules, JSON subagents with CLI `agentSpawn` session-start hooks, and MCP sync to `.kiro/` (for [#500](https://github.com/Tencent/teamai-cli/issues/500)).
- First-class Trae and Trae CN support: skills and Trae-format rules (`globs`/`alwaysApply` frontmatter) to `.trae/` in a project, user-scope rules under `~/.trae/user_rules` (`~/.trae-cn` on the CN build, which also moves user skills), and project MCP in the Claude `mcpServers` shape at `.trae/mcp.json`, mapped by both builds' targets under one shared ownership record, and each build counts as installed by its own HOME root (`~/.trae` / `~/.trae-cn`) or an explicit `--agent` entry, so no half of the pair stays a phantom sibling that retains or resyncs the other's files; the Qoder editions get the same install truth, fixing a project uninstall that retained their shared files for an edition the member never ran; Trae has no hooks or subagents surface, so those stay unsynced (for [#904](https://github.com/Tencent/teamai-cli/issues/904)).
- Multi-project management: `role` and `project` together resolve resource namespaces, and project-private learnings are isolated ([#426](https://github.com/Tencent/teamai-cli/pull/426), for [#375](https://github.com/Tencent/teamai-cli/issues/375)).
- Data partitions auto-migrate a legacy `.teamai`, resume interrupted migrations, smoke-check the clone, and keep a git-ignored backup ([#439](https://github.com/Tencent/teamai-cli/pull/439), for [#374](https://github.com/Tencent/teamai-cli/issues/374)).
- Teams add their own course-correction words via `sharing.intervention.correctionKeywords` in `teamai.yaml`. The built-in list still covers only Chinese, English and Japanese, so corrections typed in other languages count only once the team configures them. The `UserPromptSubmit` hook now stores a `correction` flag on each dashboard prompt event (for [#564](https://github.com/Tencent/teamai-cli/issues/564)).
- `teamai init <repo> --provider <name>` uses the named provider instead of detecting one, so a member of a team on self-hosted GitLab can join with `--provider git` and their existing Git authentication, without `GITLAB_TOKEN`. The choice is saved in that machine's local config and takes precedence over the team's `teamai.yaml` `provider` for PR/MR creation and for `teamai doctor`'s provider checks; an existing `teamai.yaml` is unchanged, so other members keep the team's provider, and a `teamai.yaml` that `init` creates records the provider `init` would detect without the flag rather than `git`, and stops with a `GITLAB_URL` hint on an unconfigured self-hosted GitLab. `--provider gitlab` on a host that is not the configured `GITLAB_URL` or `TEAMAI_GITLAB_HOST` stops with a hint instead of sending the token to gitlab.com. With `git`, `teamai push` pushes the branch and leaves the merge request to be opened on the Git host, exiting non-zero as it does for a `provider: git` team repo. Re-running `init` without `--provider` returns to auto-detection. The value must be one of `tgit`, `github`, `cnb`, `gitlab`, `gitcode` or `git`, and `--provider` cannot be combined with `--http` (for [#789](https://github.com/Tencent/teamai-cli/issues/789)).
- Pi Coding Agent can use team model profiles, so `teamai models switch` reaches it like every other supported agent. TeamAI writes one provider into `~/.pi/agent/models.json`, keyed by the profile ref and labelled with its `name`, holding every catalog model. Pi resolves the api and the URL per model, so that one provider covers a catalog spanning all three protocols; a model served over several protocols is registered once, preferring an OpenAI one, and declaring a model such as `claude-opus-4-8` in an `anthropic`-only group pins it to Anthropic Messages. The key is the profile ref rather than the bare `id`, which is unique only within one catalog file, so a root and a namespace profile sharing an id do not overwrite one another. A key configured from the environment is written as `$VAR`, Pi's own indirection, so no secret lands in the file, and a member's other providers in the same file are never touched — a switch over one TeamAI already wrote is not a collision, while a first switch refuses a provider the member already has under that ref. Pi's `settings.json` is left alone, so the default model stays the member's choice, as Claude's `/model` pick already is, and `PI_CODING_AGENT_DIR` is honored the way `CODEX_HOME` is. `teamai models restore` puts the file back, removing the key the last switch created even when the team has since re-pointed the profile at a different ref, and restoring without `--agent` now covers Pi too.
- First-class Muse Code support (`--agent muse`, and in the `teamai init .` picker, detected from `~/.config/muse`): skills in `~/.config/muse/skills` and, in a project, one `.agents/skills` copy shared with Codex; team rules, culture and recall blocks in `~/.config/muse/AGENTS.md`, and project rules from the session-start hook; hooks in the `hooks` block of `~/.config/muse/settings.json` (`.muse/hooks.json` in self mode), with skill use recorded from `read_skill` and session tokens read from Muse's session log; MCP servers in `settings.json` `mcpServers` and, in a project, the `.mcp.json` Claude Code reads too (a server limited to `tools: [muse]` included, and not while the team maps Claude Code's project file elsewhere), with an `sse` server left out where no Claude Code reads the file and named by `teamai doctor` where one does; agents in `~/.config/muse/agents` and `.agents/agents` with only the frontmatter Muse accepts (`name`, `description`, `model`, `tools`), so pull drops and names an effort or any other `tool_extras.muse` key, and an agent whose tools Muse has none of keeps `tools: []` rather than getting every tool; and `teamai models` switches Muse to a team profile on the OpenAI Responses route, exporting its key as `META_API_KEY` from `~/.teamai/models/env.sh`. Muse empties the environment of its hooks, so a `TEAMAI_*` switch set only on the command that launched `muse` does not reach them.
- `teamai session migrate` splits CodeBuddy into two platforms: `codebuddy` (CLI, `~/.codebuddy/projects/...`) and `codebuddy-ide` (the IDE sidebar history). IDE conversations were readable by neither before, so migrating out of CodeBuddy only ever saw CLI sessions; they can now be listed, migrated, and rolled back directly.
- `teamai session migrate` no longer writes to CodeBuddy IDE when the target is `codebuddy`. The two stores are independent and only the CLI one is listed, so the implicit double-write produced sessions that showed up in the sidebar but could neither be listed nor deleted.
- User-level session repos: `session list --all`, `session pull --all`, and `session search --all` read across every archived project (plus `_unattributed`), not just the current directory's git identity. `search --all` previously had a dead loop and never actually searched other projects.
- `session push --all` archives every workspace of one platform (with `--source`, confirmation above 5 sessions, `-y` skips), so a personal team repo can collect sessions from any directory in one run.
- Session archive keys derive from the session's own native working directory instead of the directory where the command ran. `claude-code` / `codebuddy` / `cursor` recover the native cwd from the first JSONL record; sessions whose workspace is unknowable (codebuddy-ide md5 placeholders) archive under `_unattributed` with an explicit warning.
- Re-pushing the same session updates the existing entry (dedup key: origin sessionId + author) instead of accumulating `xxx_1` duplicates.

### 🐛 Bug Fixes

- Cursor Stop hooks count user-aborted transcript turns and human prompts, where both stayed at zero. Quota and model errors are not counted as interrupts, and repeated Stop hooks keep one cumulative snapshot (for [#1736](https://github.com/Tencent/teamai-cli/issues/1736)).
- A workflow prompt step whose tool writes `"failure": null` in its result file succeeds. It used to fail though the tool had done the work. The result instruction now asks the tool to leave `failure` out unless the step failed.
- An attempt's `result.json` holds no secret of the run on disk: teamai masks a command's outputs, a tool's stdout result and a failed confined judge's output before it writes them, and the skill driver masks the result a child wrote once it reports. Before, the local driver masked them only when it reported, and the skill driver's child result not at all.
- `teamai codebase --reconcile` in a team repo commits the `teamwiki/.indices/graph-index.json` it updates and pushes it, under the import lock. It used to leave that file modified, so the next `teamai push` failed with `Cannot push: the team repo has uncommitted changes`. Product pages are not committed with it, even when staged, a run that finds nothing new leaves the file and pushes nothing, a push the remote refuses fails the command with git's reason, and the next run publishes a graph that a failed push left committed. `--dry-run` and `--output` publish nothing.
- `teamai init <url>` refuses to initialize a repository whose default branch holds `.teamai/teamai.yaml` with `mode: self` and no root `teamai.yaml` as a standalone team repo, preventing an unintended default skeleton from being pushed to the business repo's main branch (for [#1500](https://github.com/Tencent/teamai-cli/issues/1500)).
- A driver's `workflow next` without `claim` answers `not_owner` once the local `teamai-reports` checkout shows another install claimed the run, instead of leasing from a stale copy. A claim that loses a race answers `state_moved`, not `reports_failed`. An unattended `workflow resume --driver skill` no longer refuses a run that already ended as needing a person, and refuses `--hitl person`, which nobody would answer (for [#1390](https://github.com/Tencent/teamai-cli/issues/1390)).
- A failed write to teamai-reports or teamai-learnings reports what went wrong, such as the cause ssh gives, on one line without git's progress, in `teamai score --push`, `session push`, `pull` and `score --drain`, and where `pull`, `contribute` and `import` publish learnings (for [#1385](https://github.com/Tencent/teamai-cli/issues/1385)).
- A session archived on teamai-reports, scrubbed, now masks the value of every secret the team declares in `env/secrets.yaml`, whatever its name, as judge evidence and run records do. It used to mask only secret-shaped values and environment variables with secret-looking names. This covers `score --drain`, `teamai-finished-sessions`, `session push --session`, `workflow publish --sessions`, and `session push` and `session migrate --push` with `--scrub`, except into a `--repo-root` clone. A tool call whose arguments no longer parse once masked, as when a declared secret is a number in them, keeps the masked text; it used to keep the original arguments, secrets included (for [#1385](https://github.com/Tencent/teamai-cli/issues/1385)).
- An archived session no longer keeps the start of a secret its first prompt carried in its title, in `_index.json` or in its file name. The title was cut to its length before it was redacted, so the cut left a start of the secret the redactor no longer recognized. Titles are now redacted first, and a title cut inside a secret the team declares is masked from where that secret starts (for [#1385](https://github.com/Tencent/teamai-cli/issues/1385)).
- `teamai init` now reports the returned cause when member registration fails, including failures before the roster callback, and identifies a busy `teamai-reports` branch. Both paths give a retry hint and keep local setup non-blocking (for [#1267](https://github.com/Tencent/teamai-cli/issues/1267)).
- `teamai session pull` no longer stops when two machines archived sessions for the same repo. It merges whatever the member's `pull.rebase` says, rebuilds a conflicted `_index.json` from the session files and commits the merge. A conflict in any other file aborts the merge and names the files, and an unfinished rebase, merge or other git operation is left as it is, with the step that finishes it. `teamai session push` pulls once and pushes again when the remote moved ahead, instead of keeping the commit local. A failed git step prints git's own reason (for [#1133](https://github.com/Tencent/teamai-cli/issues/1133)).
- A project `.codex/hooks.json` a repository commits no longer changes with the platform of the member who pulled last. The PowerShell form the built-in Codex hooks need on Windows (#1074) moves from `command` into Codex' Windows-only `commandWindows`, so `command` is the POSIX `bash -lc "..." || true` on every platform, also on Windows, where it used to carry the machine's Git Bash path. Codex on Windows lists such an entry by its `commandWindows`, so the trust step and `teamai doctor` recognise a written entry under either command; before, the trust step reported the hooks as not loaded and left them untrusted. Team hooks are left as their author wrote them.
- `teamai ci extract-mr --mode write` updates the teamwiki through `teamai import`: under the same `<provider>__<owner>__<repo>` slug as `import --from-repo` and `--from-mr` (it used the bare repo name, so one repo had two codebases), incrementally from the baseline published with the codebase, also for a merge that only deletes source files, rebuilding `router.md` / `index.md`, and without extracting into, then deleting, a `teamwiki/` in the checkout. The GitHub Actions template checks out the merged source, which its write job never did.
- An incremental import whose commit changes no source file no longer deletes the codebase's published evidence pages. Each codebase keeps its incremental baseline (facts and interface caches) in `evidence/code/<slug>/.indices/`, so importing another repo into the same teamwiki no longer forces the next import of this one to run in full.
- `teamai import --from-repo --incremental` re-imports an unchanged clone cache into a teamwiki that does not hold that commit yet, such as a different `--output`.
- `teamai import --from-iwiki --output <dir>` no longer writes MAPS_TO edges into, or pushes, the team repo.

- `teamai doctor` no longer fails MCP delivery for a team server a tool cannot use over its transport, such as an sse server for Pi or Muse Code, which no pull can deliver to it. A note names the server, its transport and the file instead.
- `session rollback` rejects a session id that is not a single path segment. The id is concatenated into a file path, so a value containing `../` could unlink a `.jsonl` outside the platform store and remove the directory next to it.
- Same-platform migration, including CodeBuddy IDE, writes a new session id and leaves the source conversation in place. Re-migrating the same session still overwrites that copy. The old confirmation treated every same-platform migration as an overwrite of the source.
- `session push` and `migrate --push` no longer archive unredacted transcripts unless the run is interactive and confirms, or passes `--scrub` or `-y`. `-y` is that explicit yes. A non-interactive `push --all` above five sessions exits non-zero instead of printing `Cancelled.` and exiting 0.
- Cursor, WorkBuddy, and Codex still keep a transcript when list registration or indexing fails, and the command now prints that the client may not show the session.
- `session resume --dry-run` strips terminal control sequences from the archived title. A missing `_index.json` is rebuilt from the session files before dedup, so a re-push no longer hides the other sessions behind an `_1` copy. An author directory whose name starts with `_` is kept when the index is rebuilt. `migrate --push --scrub` drops local image paths from the archived copy.
- Several projects open at once each get their own team env: a bash or zsh shell loads the env of the directory it is in, on start and on `cd`, and `teamai doctor` no longer fails in every project but the last one pulled (#1018).
- ZCode, DeepSeek Harness and JoyCode now get the culture, shared-instructions and recall blocks in user scope, in the file they already read the team rules from: `~/.zcode/AGENTS.md`, `$DSH_HOME/AGENTS.md` and `~/.joycode/rules.txt`. Before, they got none of them, and a team `toolPaths` whose `claudemd` named that file made pull strip or delete it on every run while `doctor` reported it as a leftover. A `claudemd` that names another file is one these tools do not read, and pull removes teamai's blocks from it (for [#1029](https://github.com/Tencent/teamai-cli/issues/1029)).
- `teamai pull` rebuilds the search index to match what the member receives, however much smaller it gets. Leaving a project with `teamai projects set`, switching roles or the team deleting most or all of its resources used to leave the old index in place with `Index rebuild skipped: new index (0) is <20% of existing (7)`, which no pull cleared (once the team had deleted every directory the index reads, pull did not rebuild at all), so recall kept returning skills, rules and docs the member no longer had. A file the member still receives that the rebuild cannot read, or that lies under a directory it cannot list, keeps its entry from the previous index, ahead of any lower-precedence copy as a read would put it, and the rebuild names the file or directory; no other entry of the previous index carries over, and an index that cannot be written is removed rather than left as it was. `teamai recall` on an index that exists but holds nothing now says so, instead of asking for a pull the member just ran (for [#1006](https://github.com/Tencent/teamai-cli/issues/1006)).
- `teamai import --from-org --dry-run` previews the current filtered repository list in memory, instead of importing an older whitelist draft or silently skipping a fresh preview. It does not write a draft, clone repositories, take import locks or run AI enrichment (for #900, C3 organization import).
- Kiro and Qoder (and Qoder CN) now get each rule in their own rules format. Kiro ignores `paths:`, so the verbatim copy pull wrote applied every rule everywhere, and Qoder documents `paths:` only for its CLI, not for Desktop. Kiro steering files get `inclusion: fileMatch` with a `fileMatchPattern` list, or `inclusion: always`; Qoder rules get `trigger: glob` with one comma-separated `glob:` line, `{a,b}` expanded, or `trigger: always_on`. The first pull after upgrading rewrites a copy still holding what teamai delivered, even when the team repo has not moved; a copy you edited is kept and named. `teamai push` sends back only the body, and a steering or Qoder rule file with no matching team rule is the member's own: pull no longer deletes it, and push no longer offers it as a new team rule. `teamai doctor` compares each copy with the new render and its fix names the fields that tool scopes by (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- Kiro now gets a namespaced rule as a flat steering file, `rules/fe/style.md` as `fe.style.md`, as Oh My Pi does: Kiro reads only the top level of `.kiro/steering` and `~/.kiro/steering` ([kirodotdev/Kiro#10448](https://github.com/kirodotdev/Kiro/issues/10448)), so the nested copy pull wrote was never read. `teamai push` sends an edit of the flat file back to `rules/fe/style.md`, and the flat-name collision, tombstone, `remove`, `uninstall` and `doctor` handling follows. A removed dotted root rule cannot delete a live namespaced flat copy. Push and its pre-sync require a delivery record before treating a flat-name file as a team copy. A targeted uninstall names only the edited flat copies of its target tool. The first pull after upgrading writes the flat file and removes the old nested copy unless you edited it (then it names it), even when the team repo has not moved and with no delivery record (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- Oh My Pi now gets each rule in its own rules format, in `.omp/rules` and `~/.omp/agent/rules`. A rule copied verbatim had neither `alwaysApply` nor a `description`, so OMP dropped every one, and a namespaced rule in a subdirectory was never read, since OMP reads only the top level. An unscoped rule gets `alwaysApply: true`; a scoped one gets `globs` and a `description` (its first heading, or a line naming its globs), so OMP lists it in its rulebook; a namespaced rule is written flat, `rules/fe/style.md` as `fe.style.md`, and `teamai push` sends an edit of it back to `rules/fe/style.md`. A namespaced rule whose flat name another rule you receive has is not written, pull names both, and `doctor` fails; a file of your own with that name is never overwritten or removed, and a flat copy you edited after delivery is kept and named. The first pull after upgrading rewrites a copy still holding what teamai delivered, writes the flat copy of a namespaced rule, and removes the old nested copy unless you edited it (then it names it), even when the team repo has not moved and with no delivery record. `remove`, tombstones, `uninstall` and `doctor` follow the flat name (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- A rule scoped with an unquoted glob such as `paths: **/*.ts` lost its scope on every render after the first in a run, so Cursor, JoyCode or doctor could see it as always on: the frontmatter parse kept a failed attempt in gray-matter's cache. A `paths:` string is now split on its top-level commas only, so `src/{a,b}/**` stays one glob for Cursor instead of becoming `src/{a, b}/**`. Copilot read `paths: **/*.ts` as no scope at all and applied the rule to every file, and the inlined rules text (Codex, ZCode, DeepSeek Harness, Pi, Hermes, OpenClaw) dropped its `Applies to files matching` line, and the knowledge search index logged `Failed to parse frontmatter` for it on every pull and indexed the frontmatter as body text; all three now parse `paths:` the same way (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- teamai's OpenClaw hook runs. Its handler read an `event` field OpenClaw never sends and subscribed to `session:start`, which OpenClaw does not emit; its `HOOK.md` name was not valid YAML; and OpenClaw loads a workspace hook only once `openclaw.json` enables its entry, which teamai never wrote. The handler now keys on the event's `type` and `action`, runs `session-start` on `command:new`, `command:reset`, `session:auto-reset` and `gateway:startup` and `prompt-submit` on `message:received`, and passes the event's workspace as the hook's `cwd`. init, pull and `hooks inject` add `hooks.internal.entries.teamai-status-report.enabled`, unless that would narrow OpenClaw's open-ended hook discovery or you switched it off, in which case they warn and name `openclaw hooks enable teamai-status-report` (earlier versions set `hooks.internal.enabled` when `OPENCLAW_STATE_DIR` was set, so those machines see this warning until the command is run); `hooks remove` and uninstall take the entry out. The workspace and config follow `OPENCLAW_PROFILE`, `OPENCLAW_CONFIG_PATH` and `OPENCLAW_WORKSPACE_DIR` as OpenClaw does, a server-pushed `SessionStart` or `UserPromptSubmit` agent hook subscribes to the events OpenClaw emits and gets its own entry (`teamai-agent-<slug>`) so the allowlist keeps it, and `teamai doctor` fails `OpenClaw hook enabled` while the entry is missing or off (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- A project-scope `teamai pull` no longer rewrites Hermes' global `SOUL.md` rules block, and a project with no rules no longer erases it: only a user-scope pull writes it, `doctor` checks it only in user scope, and a project-scope `uninstall` leaves it. When no user-scope config exists, a project pull removes the stale team rules block an older project pull left behind and preserves other SOUL.md content. Hermes gets no project rules; in a project `init` and `doctor` say why (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- OpenCode loads the user-scope team rules again. The user `opencode.json` listed `rules/*.md`, which OpenCode resolves from the session's working directory, so it loaded the project's `rules/` instead. Pull now lists the absolute `~/.config/opencode/rules/*.md` plus one glob per namespace directory a rule lands in, replaces the old relative glob, and drops a namespace's glob once its rules no longer reach you, keeping a glob you added for a directory of your own; `doctor` checks every glob and flags a stale one, and `uninstall` removes them (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- CodeBuddy and WorkBuddy now get each rule in CodeBuddy's own format: `alwaysApply: false` with `paths:` as a block list when scoped, `alwaysApply: true` when not. CodeBuddy's frontmatter parser reads lines, so the inline `paths: ["a", "b"]` of a verbatim copy reached it as globs with the brackets in them. WorkBuddy's project rules now go into `.codebuddy/rules`, which it reads, as one copy shared with CodeBuddy: removing or excluding one tool keeps it while the other is installed, and `doctor` checks it once for both. WorkBuddy's user rules stay in `~/.workbuddy/rules`. Qoder and Qoder CN, which both read a project's `.qoder/rules` in one render, share their copies the same way. A rule file in `.codebuddy/rules` with no matching team rule is the member's own: pull no longer deletes it, and push no longer offers it as a new team rule (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- JoyCode now gets each project rule in its own `.mdc` render instead of Cursor's. JoyCode reads the frontmatter by lines, keeps the quotes Cursor's render puts around `globs` and splits the value on every comma, so a scoped rule in `.joycode/rules` matched no file. Scoped rules now get `globs:` unquoted with `{a,b}` expanded, and `alwaysApply: false`; unscoped rules keep `alwaysApply: true`. The first pull after upgrading rewrites a copy still holding what teamai delivered, even when the team repo has not moved; a copy you edited is kept and named, and while its `globs` are still quoted pull says that JoyCode applies it to no file and how to fix it. A root rule's copy that a namespace rule replaces is now removed when it still holds what an older teamai wrote there (the team `.md` for Kiro, Qoder, CodeBuddy and Oh My Pi, Cursor's render for JoyCode), instead of being kept with a warning. `teamai doctor` compares each copy with the new render (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- `teamai pull` reclaims the rule copies earlier releases left in a project's `.workbuddy/rules`, which WorkBuddy never read, and writes them to `.codebuddy/rules`, also when the team repo has not moved. It also reclaims the team rules WorkBuddy's one-time migration copied from `~/.codebuddy/rules` into `~/.workbuddy/rules`: an unedited one is re-rendered while still delivered and removed otherwise, and an edited one is kept and named. The reclaim of old rule copies now runs on every rules sync, and its warnings say why each tool does not read the copy (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- OpenCode loads namespaced project rules. The root `opencode.json` listed `.opencode/rules/*.md`, which matched no rule in a namespace directory. Pull now lists `.opencode/rules/**/*.md` in `.opencode/opencode.json`, beside the team instructions entry, and removes the old glob from the root `opencode.json`, leaving its other keys. The first pull after upgrading moves the globs in both scopes even when the team repo has not moved; `doctor` checks `.opencode/opencode.json`, and `uninstall` removes the glob from both files, deleting a `.opencode/opencode.json` left empty (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- ZCode, DeepSeek Harness, OpenClaw, Pi and JoyCode get the team rules in user scope, in a file only that tool reads: a team-rules block in `~/.zcode/AGENTS.md`, `$DSH_HOME/AGENTS.md` (`~/.dsh` by default), the OpenClaw workspace `AGENTS.md` (resolved as OpenClaw's hook resolves it), `~/.pi/agent/AGENTS.md` and `~/.joycode/rules.txt`, the always-on text Codex already gets in `~/.codex/AGENTS.md`. ZCode and DeepSeek Harness got no rules before, and OpenClaw, Pi and JoyCode got copies in `.openclaw/rules`, `~/.pi/agent/rules` and `~/.joycode/rules`, which they never read. A pull, also at an unchanged team revision, removes those copies when unedited and names the edited ones, and `uninstall` removes the block and the copies. A project pull writes none of these files; OpenClaw gets no project rules, and its culture and instruction blocks now follow the resolved workspace too, so a project's `.openclaw/workspace/AGENTS.md` is no longer written. `doctor` checks the block in each tool's file, and init and doctor say why OpenClaw gets no project rules (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- In a project, ZCode and DeepSeek Harness get the project's team rules from teamai's session-start hook, as Codex does, and Pi from teamai's Pi extension, which adds them to each run's system prompt after the team instructions. None of the three gets a user rule there, so with teamai in both scopes each rule reaches the tool once. Pi no longer gets rule copies in `.pi/rules`, which it never read: a pull, also at an unchanged team revision, removes the unedited ones and names the edited ones, and `uninstall` removes them too. `doctor` checks that ZCode's `SessionStart` hook is registered with `hooks.enabled`, that the DeepSeek Harness patch and hook config exist, and that the Pi extension is current; init and doctor say that ZCode and DeepSeek Harness drop the hook text when they compact a session, that DeepSeek Harness needs `--patch` and can miss the first request. teamai now finds DeepSeek Harness where `DSH_HOME` points (`~/.dsh` when unset) for its hook bridge and its user-scope `AGENTS.md`; skills still go to `~/.dsh/skills` (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- `teamai doctor` no longer passes rules delivered to a directory the tool never reads. A team `toolPaths` entry replaces teamai's default for that tool whole, so one written before this release still sends rules to `.pi/rules`, `~/.pi/agent/rules`, `.openclaw/rules`, `~/.joycode/rules`, a project's `.workbuddy/rules` or `.codex/rules`; `Rules delivered to <tool>` now fails there, says why the tool does not read it and what to change in the entry (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- When `openclaw.json` is not plain JSON (OpenClaw reads JSON5), teamai cannot tell which workspace OpenClaw uses, so a user pull no longer writes OpenClaw's team rules and instruction blocks to the default workspace. It warns with the file, the parse error and the fix, and `doctor` fails `Team rules are inlined in OpenClaw workspace AGENTS.md` with the same text (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- A user pull now repairs Hermes' `SOUL.md` rules block also when the team repo has not moved, so a block an older release's project pull overwrote is fixed by the first pull after upgrading; `doctor` says `teamai pull` for it (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- `teamai init` prints the Codex trust reminder when it installs hooks for the public Codex, and the reminder says that until the hooks are trusted a project's team rules do not reach Codex (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- When no team rule reaches a member any more, pull also removes a copy an older release wrote before the tool got its own rules format (a verbatim Kiro, Qoder, CodeBuddy, WorkBuddy or Oh My Pi copy, a Cursor render in JoyCode), not only one in the current format (for [#946](https://github.com/Tencent/teamai-cli/issues/946)).
- `teamai import --from-repo` and `--from-repo-list` with `--dry-run` no longer clone, fetch or reset the repo cache, take the import lock or run the AI scan. They read each repo's head with `git ls-remote` and print `Would import <owner>/<repo> at <commit>` with whether the cache is current (for [#900](https://github.com/Tencent/teamai-cli/issues/900)).
- `--dry-run` no longer discards commits you have not pushed. `teamai remove`, `teamai roles init/add/remove/update` and `teamai projects add/update/remove` pulled the team repo before their dry-run check, and a pull that cannot fast-forward resets the clone to origin; `remove` also saved this machine's placement records, and in single-repo mode both created the knowledge worktree. A dry run no longer pulls: `remove`, `roles init/add/remove/update` and `projects add/update/remove` fetch and read the clone's post-pull branch contents (origin's default branch in self mode) from a temporary checkout outside the repo, and save nothing (for [#900](https://github.com/Tencent/teamai-cli/issues/900)).
- `teamai hooks inject --dry-run` now forwards the preview flag to config loading and hook reconciliation, leaving tool settings and managed-hook records unchanged instead of injecting hooks. It reports a preview rather than a successful installation (for [#900](https://github.com/Tencent/teamai-cli/issues/900)).
- Team rules reach Codex, `codex-internal` and `tcodex`. Pull used to copy them to `.codex/rules/<name>.md`, which Codex does not read, and `teamai doctor` reported them delivered. In user scope they now go into a team-rules block of the tool's own `AGENTS.md` (`~/.codex/AGENTS.md`), beside the culture, shared-instructions and recall blocks. In a project the session-start hook adds the project's rules and those blocks to each session, and to a spawned subagent through a new `SubagentStart` entry, with `additionalContextLimit: 0` so Codex keeps them whole; pull leaves the project `AGENTS.md`, which other tools read too, unchanged. Pull removes the `.md` copies earlier pulls left in the Codex rules directory at its recorded `toolRoots` location, including a publisher's bare local copy, keeping an edited one with a warning. Pull and uninstall keep a removed rule's legacy copy unless it matches its recorded delivery hash; a missing record proves nothing about local edits. A path-scoped rule is rendered without frontmatter after an `Applies to files matching: <globs>` line, in Hermes' `SOUL.md` too. `teamai doctor` checks the user-scope block and, in a project, both hook entries' limit. The public Codex asks once to approve the changed teamai hooks (for [#938](https://github.com/Tencent/teamai-cli/issues/938)).
- `teamai pull` names the skills it removes because they are no longer delivered here, in one line, instead of a `debug` line calling them excluded and a summary that says `No resources to sync`. Picking a role or project, or an admin adding `manifest/projects.yaml`, takes root skills away, since the root `skills/` is then the tag catalog; the line then says that `teamai tags subscribe <tag>` brings one back. A namespace skill removed because its namespace is no longer active is named too. The usage guide and the multi-project design no longer say a member with no project still gets `common` or every root item (for [#911](https://github.com/Tencent/teamai-cli/issues/911)).
- `teamai pull` keeps the `teamai tags subscribe <tag>` recovery line when the skill directory it removes is byte-identical to an inactive namespace copy: that copy made the namespace cleanup phase remove the directory first, and the hint was lost, because pull inferred whether a root skill had left from which phase did the removing. The hint now follows the repo — it appears exactly when the team repo holds the removed skill at the root, the copy a tag delivers — so a namespace-only skill removed on deactivation is still named without the hint. The usage guide no longer says a member with no role gets no skills at all, in English or Chinese: root skills still arrive through a tag (review of [#917](https://github.com/Tencent/teamai-cli/pull/917)).
- `teamai pull` keeps a skill, rule or agent you changed since teamai delivered it instead of overwriting it, and names it: `Kept <path>: you changed it since teamai delivered it`, with a warning when the team version has changed since, which `teamai push` repeats for that copy, since the SessionStart pull is silent. Pull records the sha256 of what it writes at each path in the checkout's record, and the pre-push sync records its writes too, so a copy counts as changed only against that record; a skill counts as one copy, and files only you added do not count. The copies of other tools still update. `--force` keeps these copies, `--dry-run` prints `Would keep <path>`, and a copy of an item the team removed stays when you changed it. To take the team version, delete your copy and run `teamai pull --force`. There is no record before the first full pull on this version, or in a new worktree, so that pull overwrites as before. A file you added to a skill at a path another team version of it has is no longer named on every pull, and `teamai doctor` no longer fails a rules or agents check, or points at `teamai pull --force`, for a kept copy: it lists one as `changed by you (kept by pull)` beside any other problem (for [#822](https://github.com/Tencent/teamai-cli/issues/822)).
- On macOS, the git commands behind pull, push, reports and learnings publishing no longer wait on a PATH search each time they run. teamai spawned `git` by name, and on macOS that lookup costs a few milliseconds for each PATH entry ahead of git's directory: 30-67 ms per call with a typical PATH, while git itself takes about 8 ms. teamai now runs the `git` that lookup would pick by its absolute path, found once and again whenever PATH changes or that `git` is gone or no longer executable, and only once a `git --version` by that path starts. On macOS 26 an up-to-date `teamai pull` drops from 1.3 s to 0.4 s with a 42-entry PATH, and from 2.0 s to 0.4 s with the PATH an npm script gives; macOS 27 no longer shows the lookup cost. Windows, a PATH with an empty or relative entry, a first `git` on PATH that does not start (a missing interpreter, no execute permission), and the few one-off git calls outside these paths (provider clone, version and user probes) keep the bare-name spawn (for [#868](https://github.com/Tencent/teamai-cli/issues/868)).
- On Node 24, `teamai codebase --extract`, and the `teamai import` and CI extract paths that run it, no longer abort with `Fatal process out of memory: Zone` on a repository with `.swift` files. V8's optimizing Wasm compiler (nodejs/node#63421) ran out of memory on the tree-sitter grammars, so the AST track now keeps them on V8's baseline tier on Node 24 and later. That also cuts the TypeScript grammar's peak memory there from about 1.4 GB to about 0.1 GB, for a parse about 1.6x slower; Node 20 and 22 are unchanged (for [#860](https://github.com/Tencent/teamai-cli/issues/860)).
- `teamai remove mcp ambiguous` removes a server named `ambiguous` from `mcp/mcp.yaml`. The name matched the value `remove` used internally to mean "refused", so the command printed `Nothing was removed.`, exited 1, and gave no reason (for [#862](https://github.com/Tencent/teamai-cli/issues/862)).
- When `TEAMAI_GITLAB_HOST` and `GITLAB_URL` name different hosts, GitLab commands stop with an error naming both, before any request. A repo on `TEAMAI_GITLAB_HOST` was detected as GitLab while every API call, the token included, went to `GITLAB_URL`. An invalid `GITLAB_URL` is now reported as such by `init` instead of as a failed GitLab login (for [#789](https://github.com/Tencent/teamai-cli/issues/789)).
- A misspelled top-level key in `mcp/mcp.yaml` or `hooks/hooks.yaml` (`server:` for `servers:`, `hook:` for `hooks:`) no longer removes every installed team MCP server or hook: such a file read as empty. It now fails like a file that does not parse, so pull keeps what is installed, and pull and `teamai doctor` name the file, the keys found and the key expected. An extra top-level key beside `servers:` or `hooks:` is still ignored (for [#822](https://github.com/Tencent/teamai-cli/issues/822)).
- The closing line of `teamai recall` output is in English (for [#822](https://github.com/Tencent/teamai-cli/issues/822)).
- The dashboard event log no longer drops events to a compaction race. `~/.teamai/dashboard/events.jsonl` is appended by every dashboard hook on the machine, and compaction shrank it by a lock-free read → filter → temp-file → rename, so an event appended between the rewrite's read and its rename was overwritten and lost: the dashboard's sessions, interventions and prompt counts under-counted until the next rebuild. Every writer that may modify the file now takes `events.jsonl.lock` (the `acquireLock` retry the usage file took for the same lost update, [#803](https://github.com/Tencent/teamai-cli/issues/803)): a hook append waits up to ~250 ms, inside its foreground budget, and one that gives up records its line in an `events.pending-<uuid>.jsonl` side file that the next lock holder folds into the file before it writes, so an event is late, never gone; the line's `pendingId` keeps a fold from appending a side file twice, identical events in separate side files are both kept, and the id stays in the raw file — a compaction keeps it too, as the usage file's rewrite does — until the side file itself is gone, while no reader ever sees it. Side files fold in their events' own time order, and a compaction classifies sessions in time order as every reader does, so a side file that outlived newer appends cannot place an older event after them and re-mark a live session stopped. A compaction that finds the log below its threshold and no side files to fold still runs lock-free, so the common case costs one read and no lock. A rewrite waits up to ~5 s for a peer's rewrite and skips — leaving the file as it is for the next compaction — when a live holder outlasts the wait, and a lock whose owner is gone is reclaimed (for [#804](https://github.com/Tencent/teamai-cli/issues/804)).
- A broken team file no longer wipes or downgrades what a member has installed. An `mcp/mcp.yaml` or `hooks/hooks.yaml` that did not parse reconciled to an empty set and removed every team MCP server or hook from every tool, and two active namespaces defining one skill or agent aborted the pull for the whole scope, skipping rules, env, docs and cleanup. Now a file in the active set that does not parse or cannot be read, a name repeated inside one file, or one name in two active namespaces stops only that resource type for the run: env keeps `env.sh`, hooks and MCP keep their entries (the built-in hooks, with the session-start pull, are still installed where missing: with the root hooks file's `builtin:` overrides when it parses, and otherwise with their defaults only in a tool that has none yet; `teamai init` says the team hooks were not installed), model profiles leave switched agents alone, skills and agents keep what is installed, and every other type still syncs. The warning names the file or both files and the fix, and for env, hooks, MCP and models is also written to `~/.teamai/debug.log` for session-start pulls (for [#707](https://github.com/Tencent/teamai-cli/issues/707)).
- In single-repo (`kind: self`) mode, every checkout of the business repo now publishes learnings and reports. The `teamai-learnings` and `teamai-reports` checkouts and the queue of unpublished learnings lived in each checkout's own `.teamai/`, and git checks a branch out in one worktree only, so the first checkout to create them locked every other one out (`'teamai-learnings' is already used by worktree`), and a learning queued in a linked worktree was deleted with it by a plain `git worktree remove`. They now live in the project partition that every checkout shares, and the search index is kept per checkout, so `recall` no longer serves another checkout's index with paths into it. On upgrade, `init`, `pull`, `push`, `contribute` and `import --from-mr` migrate a checkout's old install, moving its queue into the partition without overwriting anything (or into `pending-learnings.self` when another checkout has since switched the project to another kind; an old git-mode install beside the knowledge of a switch to single-repo mode goes to `.teamai.bak`, its queue to `pending-learnings.git`); `contribute` and `import --from-mr` stop, saving nothing, while that data cannot move out of the checkout; and the first command that needs a side-branch checkout removes the old one from `.teamai/`; one with uncommitted changes is kept, a warning names it and says what to do, and `recall maintenance` and `recall promote` stop until then, while another command holds the learnings or reports lock, and when a checkout cannot be created, naming the cause. A git-mode install of the same project uses the same partition paths, so a checkout that belongs to the other repository is refused, never reused or removed, with the command that clears it, and so is one whose repository was moved or deleted; its votes are not counted, `init` deletes the search indexes built for the old repository, learnings the old install still had queued are set aside in `pending-learnings.<old kind>` rather than published by the new one (and in `pending-learnings.<kind>-<repo>` when `init` points an install at another team repository of the same kind, which on `main` published them to the new one; the same repository written another way keeps them, [#823](https://github.com/Tencent/teamai-cli/issues/823) item 13), and `uninstall` lists every unpublished queue before it asks. (for [#808](https://github.com/Tencent/teamai-cli/issues/808)).
- A scope's usage file no longer grows without bound where it is never reported: an http source, a team with `usageReport: false`, or a remote that rejects every push. `teamai pull` keeps its newest 5,000 events, so `teamai stats` still shows recent usage there, the local file being its only source. In a reporting scope whose report does not complete while it holds more than 5,000 events, the dropped events were never reported. The cap runs after the report has removed the events it sent, so it cannot shift that removal onto events not yet reported, and a file at or below the cap is not rewritten. Hook appends, the report's truncate and the cap now share one lock beside the usage file, and a rewrite goes through a temp file that keeps the file's mode, so a rewrite no longer loses an event recorded while it runs, nor the file on a kill or a full disk. A hook that cannot take the lock within ~250 ms records its event in a `*.pending-<id>.jsonl` file beside it, which the next lock holder appends; a rewrite that cannot take it within ~5 s leaves the file as it is. A pending file gets no wider mode than the usage file (owner-only while there is none), and an in-workspace `.teamai/.gitignore` ignores the lock, a rewrite's temp copy and the pending files; `pull` and `push` add those entries to an existing single-repo one, and the first pending file or rewrite adds them to an existing project-scope one (for [#788](https://github.com/Tencent/teamai-cli/issues/788)).
- `teamai stats` no longer counts a session twice, and no longer counts another project's sessions. Its dashboard section added the whole machine's local `events.jsonl` metrics to the scope's already-reported totals from the team repo, so every session that a `pull` had reported — and that stays in the event log until compaction — was counted once by the team total and once again locally, and sessions whose `cwd` belonged to a different project were added to this scope's as well. It now filters the event log the way `teamai pull` reports it (only the sessions recorded in the current scope, see #785) and adds only what that scope has not reported yet, derived from the same per-scope `reported-*` snapshots the report path advances — so the local figure agrees with the team's instead of exceeding it. When the reported totals could not be read at all (no stats file, an unreadable one, a reports worktree that is not there), or when they exist but hold nothing yet, nothing is subtracted — a snapshot can name a session the team file never received, so a non-empty team total is what licenses trusting them, and a session the member can see happening is never hidden. The per-repo and by-hour breakdowns read that same filtered log, so they stay inside the scope; they answer a different question from the headline — what this machine's retained event log holds, per repo — and both the headings and the `--by-repo` / `--by-time` flag descriptions now name that source instead of presenting them as a split of the headline (for [#768](https://github.com/Tencent/teamai-cli/issues/768)).
- The data-partition migration no longer retires a legacy `<repo>/.teamai/` while the partition's `config.yaml` cannot be read. `teamai init`, `pull` and `push` took a partition config that merely existed as a finished migration and renamed the legacy directory to `.teamai.bak`, although it held the only config that still loaded. A partition `config.yaml` that is empty or cannot be opened, does not parse, does not validate, or is not `scope: project` now leaves the legacy directory in place and names the file to fix; once it is fixed, the next of those commands retires it as before. A partition directory whose `config.yaml` was moved aside is no longer replaced by a fresh copy of the legacy directory, which deleted what the partition held; the migration waits and says to restore the file or move the directory aside (for [#797](https://github.com/Tencent/teamai-cli/issues/797)).
- `teamai recall <query>` searches nothing in a project whose config exists but cannot be read, and says why. Detection skipped the broken file and searched whatever loaded next: the user scope, or a legacy `.teamai/` behind a broken partition that may belong to another team, whose knowledge was returned and whose documents got recalled counts. It now prints ``Nothing was searched: <file>: <reason>. Fix the file, or move it aside and run `teamai init` to write a new one.`` and exits 1, and `recall --check` does the same instead of printing `NOT_RELEVANT`, which told the recall subagent the team had no knowledge. The `teamai-recall` subagent a pull from this release deploys relays that line to the member, telling the main conversation to move the file or re-run `teamai init` only with their consent. (for [#796](https://github.com/Tencent/teamai-cli/issues/796)).
- `teamai pull` syncs nothing in a project whose config exists but cannot be read, and says why. Detection skipped the broken file and pulled whatever loaded next: the user scope, or a legacy `.teamai/` behind a broken partition that may belong to another team, whose skills, rules and docs were deployed and to which the project's usage was reported. It now prints ``Nothing was synced: <file>: <reason>. Fix the file, or move it aside and run `teamai init` to write a new one.`` and exits 1. A session start there runs no pull, seeds no agent directory and stashes no package hint; `teamai pull --silent`, which hooks from before `hook-dispatch` still run, prints nothing, writes the reason to `~/.teamai/debug.log` and exits 1. This is the rule team hooks and usage follow since [#748](https://github.com/Tencent/teamai-cli/issues/748) (for [#784](https://github.com/Tencent/teamai-cli/issues/784)).
- The legacy `teamai dashboard-report` command no longer records dashboard events in a directory that never set up teamai. A current install writes only `teamai hook-dispatch`, whose dashboard-report handler declares `requiresConfig` and is dropped when no config resolves for the hook's `cwd`; the old subcommand stayed ungated, so a hook left behind by an earlier install kept recording events for every project it fired in, and those sessions were then reported by whichever scope pulled next. It now applies the same gate `teamai contribute-check` was given, asked about the session's `cwd` — or, for a host that sends none, the directory the hook runs in (for [#768](https://github.com/Tencent/teamai-cli/issues/768)).
- `teamai update --dry-run` now checks for a CLI update without installing, refreshing hooks, taking a lock or saving TeamAI's version-check state. Combining it with `--check` also leaves that state unchanged (for [#900](https://github.com/Tencent/teamai-cli/issues/900)).
- The lock behind `pull`, `push`, the reports and learnings worktrees, learnings publishing, migration, self-mode bootstrap and the update check no longer hands one lock to two live processes. Reclaiming a stale lock renamed over whatever file was there once it had judged the lock stale, and it judged live locks stale: one that had just been released (and could be re-created by a third process before the rename), one whose owner had created it but not yet written it, one owned by a process running as another user (for example a `sudo teamai` run), and one it could not read. Under 16 processes contending on one lock, about 1% of acquisitions overlapped another holder, enough for two pulls to report the same usage twice. Now only a lock whose owner is provably gone is reclaimed; a lock that vanished gets one more exclusive create, and a new lock is published with its content already in place (written to a temp file, then hard-linked to the lock name; a filesystem without hard links falls back to the previous create). A lock that names no owner (empty, partly written, unreadable) is never reclaimed: if a crash left one, `pull` and `push` report busy until it is removed, and a warning names the file. Migration skips the lock's temporary files, which a contending pull creates and removes while the copy runs. With the change, the same stress run shows no overlap (for [#760](https://github.com/Tencent/teamai-cli/issues/760)).
- Team hooks stay out of projects that never set up teamai. A project-scope install puts its hooks in the home directory, so they fire in every project on the machine, and with no config for the directory they used to run anyway: the end-of-session share reminder (shown there even with recall off, a case a configured team never sees), the TodoWrite recall nudge, and the local recording of sessions and skill usage that a later report from another project pushed to its team. A handler that needs a team now declares `requiresConfig`, and the dispatcher drops it when neither a project nor a user config resolves for the hook's `cwd`; only machine-level work runs there (CLI update check, session-start pull, local agent, package hints the pull stashed). A config that exists but fails to parse reads the same way, so it withholds team prompts rather than running all of them, and for team hooks and skill usage an unreadable project config never falls back to the user scope, nor to a lower-priority project config such as a legacy `.teamai/` behind a broken partition. A host that sends no `cwd` (OpenClaw) resolves the project from the directory it runs the hook in, a `cwd` that no longer exists resolves to the user scope instead of failing the hook, and the legacy `teamai contribute-check` command that older installs still call follows the same rule (for [#748](https://github.com/Tencent/teamai-cli/issues/748)).
- Every team hook handler now works in the scope `hook-dispatch` resolved for the hook's `cwd`. The team correction keywords, votes and webhooks read their config again from the directory the hook process ran in, so when that `cwd` no longer existed (a deleted worktree) and the host started the hook inside another project, that project's keywords were applied, the session's votes were recorded under its member and pushed to its team, and its webhooks fired. The background handlers (session-start pull, webhooks, update check) also run again when that `cwd` no longer exists: on macOS and Linux their detached process was started in it, so the start failed silently and none of them ran. It now starts in the temp directory, as on Windows (for [#752](https://github.com/Tencent/teamai-cli/issues/752)).
- Votes stay with the team of the scope they were cast in. Every scope used to record into one `~/.teamai/votes/<user>.yaml`, so a vote cast in one project (by `teamai recall feedback`, a recall search, or a Stop hook whose push failed) was pushed to the team of whichever scope synced next. Votes now go to the data directory of the scope that resolves for the session's directory (`<dataHome>/votes/` for a project, `~/.teamai/user-votes/` for the user scope), and the Stop hook, the pull report, `teamai recall feedback` and the knowledge-base vote view each read only that scope's votes. Since a scope's file starts empty, `teamai recall feedback --negative` also counts the upvotes that scope's team already holds, so a doc upvoted before the upgrade can still be lowered. In a project whose config cannot be read, `teamai recall feedback` records nothing and exits 1 instead of recording into the user scope, a recall search records no recalled count, and the knowledge-base report names the broken file instead of showing the user scope's votes. Votes in `~/.teamai/votes/` name no project, whether an earlier release left them there or writes them again after a rollback, so this release never reads or pushes them; the team's `votes/<user>.yaml` keeps its format (for [#787](https://github.com/Tencent/teamai-cli/issues/787)).
- Skill usage stays with the team of the project it was recorded in. Every scope used to append to one `~/.teamai/usage.jsonl`, so whichever project pulled next reported every project's skills to its own team, including skills that exist only in an unrelated private repo. Usage now goes to the data directory of the scope that resolves for the session's directory (`<dataHome>/usage.jsonl`: the project partition, or `<repo>/.teamai` for an install not yet migrated to one, and `~/.teamai/user-usage.jsonl` for the user scope), each report reads and truncates only its own file, and `teamai stats` shows the current scope's usage. Events in `~/.teamai/usage.jsonl` name no project, whether an earlier release left them there or writes them again after a rollback, so they are never read or reported. Stats already pushed are not rewritten (for [#748](https://github.com/Tencent/teamai-cli/issues/748)).
- `teamai init` no longer hangs without a terminal. When the provider had no session it spawned `gh auth login --web` (or `gf auth login`, `cnb login`) with inherited stdio and waited for a browser device flow that nobody could complete, about five minutes for GitHub, then exited with the provider's error and no hint of the missing credential. Each login now refuses up front when the run is not interactive and names the credential to prepare (`GITHUB_TOKEN` / `GH_TOKEN`, `CNB_TOKEN`, or for TGit a prior `gf auth login`, since a `TGIT_TOKEN` PAT is REST-API-only and cannot clone). A run is non-interactive when stdin is not a TTY or when `CI` or `TEAMAI_NONINTERACTIVE` is set, so an agent sandbox with a pseudo-terminal can declare itself unattended, and every prompt in the CLI follows the same rule. `git` also runs with its prompts closed in that case — `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=echo` and `GCM_INTERACTIVE=never`, each only where the caller set nothing — so a missing clone credential fails at once instead of waiting on a terminal prompt or an askpass or credential-manager dialog. `ssh` keeps its own settings: its batch flag is only reachable through `GIT_SSH_COMMAND`, which would override each repository's `core.sshCommand` (for [#711](https://github.com/Tencent/teamai-cli/issues/711)).
- A `manifest/roles.yaml` that exists but does not parse now fails the pull for that scope instead of warning and syncing with no role filter at all, for a member with no role as much as for one with a role. The same applies to `init` and `push`, which each fell back to a guess at the namespaces when any error came out of the loader. The legacy role migration skips with a warning instead of failing, so every command, `pull` included, still loads the config and can fetch the fixed manifest; until it can run, the member holds no role rather than every role, so hooks and MCP servers scoped by `roles:` reach them no more than skills do. For a member with no active project that fallback meant an unfiltered sync, so a broken manifest delivered every namespace it was written to gate. Only an absent manifest still means "this team does not use roles"; an unreadable or empty file is an error, as it now is for `manifest/projects.yaml` too. `push` stops at its scan for such a manifest (exit 2) even with `--role <ns>`, since the scan needs it to tell which namespaces are the member's.
- `teamai members list` and `teamai projects members` read the roster registered before the reports switch, so a team upgrading past the orphan-branch split no longer sees "No team members registered" while its `members/` still lives on the default branch. The default-branch copy becomes a read-only inherited root, the way learnings' already was: listed in union with the `teamai-reports` copy, with the branch copy winning when the same file exists on both; nothing is copied or deleted, and a cold `members list` still does not publish the reports branch. Member registration merges against the inherited copy too, so a re-init keeps the original `registeredAt` and projects. Fixes [#735](https://github.com/Tencent/teamai-cli/issues/735).
- Cache GC now rejects partial integers such as `12abc`, decimals, zero and unsafe integers for `--max-bytes` and `--stale-days` before deleting anything. An invalid `TEAMAI_CACHE_MAX_BYTES` value falls back to the default 5 GB limit instead of using a numeric prefix.
- `teamai session save` serializes the monthly log's read, duplicate check and atomic replacement across processes. Concurrent Agent sessions no longer overwrite each other's summaries or report duplicate saves as new writes. Read failures preserve the existing log, and an unavailable lock reports a retryable error after a bounded five-second wait.
- Each scope reports only the dashboard sessions recorded in it. Every scope read one machine-wide event log and picked its sessions out by the `cwd` they started in, so a user-scope pull reported every project's sessions to the user team, a project never reported its Copilot sessions (teamai does not record Copilot's `cwd`), and a session started under a symlinked path (or `/tmp` for `/private/tmp` on macOS) never matched its project. Each event now records a key (a hash, so no path is stored) of the data directory of the scope `hook-dispatch` resolved, and a report keeps only its own scope's. A session in a directory that resolves to no project (a subdirectory of a non-git project, a git submodule or nested clone) is the user scope's, as for skill usage. A session is reported once, whole, by the scope it started in, even after a `cd` into another project: its Stop carries the whole transcript's totals, so reporting its later part elsewhere would count them twice. A session ends with its session end or process exit (a process exit recorded right after its session end is the same session), so a later session that reuses its ID (Copilot's fallback ID is the parent process ID) is attributed and counted on its own, even when an earlier release reported that ID for another scope. Events recorded by an earlier release go to the scope their `cwd` resolves to now (a nested clone under a project is not the project's); events with no `cwd`, or one removed since, are reported by no one. The usage guide explains how to remove by hand a skill an earlier release reported into `stats/<user>.yaml` from another project (for [#785](https://github.com/Tencent/teamai-cli/issues/785)).
- Each scope keeps its own snapshots of the dashboard sessions it already reported. They were machine-wide and keyed by session ID, so a session ID reused in another scope (Copilot's fallback ID is the parent process ID) was taken as already reported there and sent nothing. Each scope now keeps its own (`<dataHome>/dashboard/reported-*.json`, and `~/.teamai/dashboard/user-reported-*.json` for the user scope), seeded the first time from the shared `~/.teamai/dashboard/reported-*.json`, so the first report after the upgrade sends nothing already reported. The shared file is no longer written; after a rollback an earlier release writes it again, and only a scope not yet seeded reads it (for [#786](https://github.com/Tencent/teamai-cli/issues/786)).
- Usage reporting scopes sessions by path on Windows too. The project/user scope filter compared an event's `cwd` against `projectRoot` with a hard-coded `/` separator, so on Windows only a session started in the project root itself matched: every session started in a subdirectory was dropped from the project team's report and counted in the user scope's instead, which is the isolation the usage guide promises. Windows paths are also compared case-insensitively, so a drive letter or a directory name spelled with different case in the two sources no longer leaks a project session into the user scope. POSIX paths keep their own rules: case-sensitive, and a `\` in a filename stays part of the name.
- `teamai tags subscribe` and `teamai tags unsubscribe` now invalidate the pull revision cache, as `teamai skill exclude` already does, so the next `teamai pull` applies the new subscriptions instead of reporting "Already synced" when the team repo has not changed.
- `teamai pull` now deletes a tombstoned agent under all three render extensions, so the Codex `.toml` and Kiro `.json` copies of a removed agent no longer survive on other machines. The cleanup also runs when the team repo rev is unchanged, so an upgrade reaches machines that already pulled the tombstone with an older CLI. `teamai remove agents <name>` also honours `enabledAgents` and no longer deletes from excluded tools. Fixes [#576](https://github.com/Tencent/teamai-cli/issues/576).
- `teamai remove rules <name>` and `teamai remove skills <name>` now honour `enabledAgents` and leave excluded tools untouched, matching the whitelist `teamai pull` already applies when it cleans up a tombstoned resource. Fixes [#590](https://github.com/Tencent/teamai-cli/issues/590).
- `teamai pull` and `teamai mcp inject` no longer write team MCP servers into installed tools outside `enabledAgents` or listed in `disabledAgents`, the same gate skills, rules, agents and hooks already use. Servers injected before the upgrade are left in place, and `teamai uninstall` still removes them.
- `teamai import --cache-status` and `--cache-gc` now expose their existing JSON output through the CLI `--json` option.
- Course-correction matching normalizes prompts and keywords to Unicode NFC, so composed and decomposed accents match. Stored prompt summaries and the 60-second correction window are unchanged. Fixes [#573](https://github.com/Tencent/teamai-cli/issues/573).
- Course-correction detection matches keywords in space-separated scripts as whole words, so Spanish "segundo" no longer counts as `undo` (for [#564](https://github.com/Tencent/teamai-cli/issues/564)).
- `teamai doctor` no longer assumes TGit before initialization and now exits with code 1 when any diagnostic check fails.
- CodeBuddy IDE history roots are detected in both on-disk layouts. The `default` instance keeps `history` one level higher (`<extId>/CodeBuddyIDE/history`), and failing to recognize it skipped every conversation under that instance.
- CodeBuddy IDE 32-hex conversation ids are reused as-is instead of being hashed a second time. Write and delete computed different ids, so `rollback` reported success while leaving the conversation in place.
- CodeBuddy CLI project directories are encoded with CodeBuddy's own rule — only path separators become `-`, spaces are kept. The previous catch-all encoding turned `.../teamai cli` into `...-teamai-cli` and such workspaces could never be listed or read.
- CodeBuddy session titles no longer leak injected prompt text. Both the CLI and the IDE pick the first real user message (skipping `<system-reminder>`-style wrappers) instead of displaying raw prompt XML in `session migrate` listings.
- `claude-code`, `workbuddy`, and `cursor` titles get the same injected-text cleaning as CodeBuddy; their first "user message" is often a `<system-reminder>`-style wrapper too, which used to become the archived session name.
- Migrating **into** `claude-code` now writes a `summary` record, so `claude --resume` shows the session's real title instead of the bare session id (e.g. `824ff784`). `readSession` also honors that record, so write→read roundtrips keep the title.
- Session archive dedup key includes the platform: the same session pushed as `codebuddy` and re-archived after migrating to `claude-code` are two artifacts, not an update. Existing repos where a cross-platform overwrite already happened keep the surviving copy.
- Git operations in `session push` / `migrate --push` / `pull` no longer crash with a stack trace when the team repo is not a git repository, lacks a remote, is missing, or hits a concurrent `index.lock` — each prints a one-line English error with the repo root and exits 1.
- A corrupted `sessions/**/_index.json` now prints a warning with the rebuild command instead of silently emptying the dedup key (which used to produce `xxx_1` duplicates on the next push).
- Interactive prompts treat EOF like an answer of "n": `session push --all` and platform selection print `Cancelled.` and exit 0 instead of hanging into a silent success. `--limit` values that are not positive numbers fall back to the documented default instead of negative-slice trimming. A closed output pipe (`| head`) exits cleanly instead of dumping an EPIPE stack.
- `session push` remote failures report git's actual `fatal:` line instead of the contentless `Command failed: git push origin` first line.
- Codex sessions keep their per-message timestamps: `readSession` reads `response_item.timestamp` and `writeSession` stamps records with the message's own time instead of the migration moment (roundtrips through claude-code no longer collapse the timeline). Codex session lookup matches whole ids — a 4-character prefix can no longer resolve to a different session file.
- Cursor duplicate-write idempotency restored (a malformed UUID regex made `writeSession` mint a new id every time, piling up copies), and cursor/workbuddy titles skip tool-output snippets and injected `ai-title` wrappers.
- `workbuddy` / `claude-code` / `cursor` `extractMeta` no longer stop scanning at the first injected text block, so a real question after a `<system-reminder>` wrapper becomes the title.
- Project directory names encode the symlink-resolved cwd for `claude-code`, `codebuddy`, `cursor`, and `workbuddy`. On macOS, writing with `--target-cwd /tmp/x` used to land in a directory nothing could list back, because listing runs with the resolved `/private/tmp/x`.
- `session push` no longer crashes with a stack trace when the remote push fails (no upstream, read-only HTTP mode, network) — the local save and commit already succeeded, so it prints a warning and keeps them.
- CodeBuddy IDE workspace hashes resolve symlinks before hashing. On macOS, writing with `/tmp/foo` and listing from `/private/tmp/foo` used to produce two different workspaces, so migrated sessions appeared to vanish.
- `migrate --push` re-reads exactly the migrated target session ids instead of "the N most recent" of the target directory, which could push unrelated pre-existing sessions while dropping the migrated ones.
- Pushed session meta no longer lies: `fidelityScore` records the real migration preview score instead of a hardcoded 1.0, and `createdAt` keeps the session's own creation time instead of the push time (the latter also skewed `session search` time-decay ranking).
- `session push` no longer reports "✓ Pushed N session(s)" when nothing was committed (empty pushes print "No changes to push").
- `session resume` failures explain that the session may be archived under another project identity and suggest `session search --all` / `--cwd`, instead of a bare uncaught error.
- 14 Chinese user-facing strings in `session-flow` (console output and thrown errors) are now English, per the project's English-output rule.
- Sessions restored from a team archive no longer read local files. An archived image block names a `filePath`, and restoring it used to read that path and embed the bytes, so a crafted archive could pull any readable file (an SSH key, a credential file) into the restored session. Restored sessions are marked untrusted and only inline image data is written; local reads additionally require an absolute path with an image extension. CodeBuddy IDE asset and message file names are reduced to a bare file name, so an archive-controlled label or message id can no longer write outside `assets/` or `messages/`.
- Archive writes refuse a path whose existing ancestor is a symlink. Team-repo checkouts carry symlinks, and `sessions/repos/<repo>` or an author directory pointing elsewhere made every write (or delete) land outside the repository, overwriting arbitrary writable files.
- `session push` / `migrate --push` strip credentials from the git remote before archiving it. `https://oauth2:TOKEN@host/org/repo.git` (CI checkouts) kept the token in archive metadata, indexes and `list --all` output, publishing it to the team. `ssh://git@host/org/repo.git` and `git@host:org/repo.git` now canonicalize to the same identity as the https form.
- Repository directory names are encoded injectively (`%XX` instead of folding every separator onto `_`). `github.com/org/a/b`, `github.com/org/a_b` and `github.com/org/a:b` previously shared one directory and one index, mixing two repositories' sessions; author directories also escape `\`, the separator Windows uses.
- A failed `git commit` is no longer reported as "No changes to push". Hook, signing, identity and permission failures all exit non-zero and were swallowed as `null`, so the archive stayed staged while the command printed a clean-tree message. `session push` now stages and commits only the files it wrote, instead of `git add sessions/` picking up every pre-existing change under that directory, and a failed remote push exits 1 instead of printing "✓ Pushed".
- `session rollback` reports the truth. Every adapter now returns whether anything was deleted, `rollback --cwd <dir>` no longer falls back to a global delete when the directory cannot be resolved (that removed another workspace's copy of the same session), and Codex / Cursor / WorkBuddy unregister their global index entry only after confirming the scoped transcript exists.
- `session migrate` rejects an ambiguous session-id prefix (it used to migrate every match), and an ambiguous archive name now asks for `--author` instead of picking one. `migrate --all` asks for confirmation above 10 sessions and, in a non-interactive run, refuses with a non-zero exit instead of printing `Cancelled.` and exiting 0 — a script used to read that as "every session was migrated". Confirmations now use the CLI's `isInteractive()` rule (stdin TTY and not `CI` / `TEAMAI_NONINTERACTIVE`) rather than `process.stdin.isTTY`, so a pseudo-terminal nobody is reading no longer blocks on a prompt.
- `session pull --all` rebuilds indexes by scanning archive directories, so repositories whose `_index.json` is missing or corrupt are repaired instead of skipped — they were exactly the ones needing repair. Rebuilt entries keep `meta.origin.title` and `meta.origin.author` instead of the truncated file-name slug and the sanitized directory name, which used to degrade every title and break `--author` filtering.
- `session push --all` attributes each session to the git identity of its own workspace instead of one identity resolved from the command's directory, and `session list` / `search` output strips terminal control sequences from archived titles, authors, repository identities and snippets.
- Cursor's and WorkBuddy's SQL scripts (which contain the full conversation text) are piped straight to `sqlite3` instead of being written to shared temporary storage, where the file name was predictable and a symlink planted there would have been written through.
- A corrupted `sessions/**/_index.json` is rebuilt from disk before the next entry is written, instead of being read as empty and overwritten with just the new session — which removed every other session of that repository from `list` while its files stayed on disk. If the index cannot be rebuilt, `push` stops with an error instead of committing a partial archive. Repositories whose index is missing are rebuilt in the directory that was scanned, so a legacy `_`-folded directory name no longer loses its index to the new encoding.
- Repository identities are encoded byte-wise (`encodeURIComponent`), so a non-ASCII identity survives the round trip; it previously came back as a mangled prefix. Git hosts are lower-cased, so `GitHub.com/Org/Repo` and `github.com/org/repo` are one repository instead of two archive directories.
- Derived target session ids hash the resolved cwd (`/tmp/x` and `/private/tmp/x` are one workspace on macOS), so a re-migration overwrites instead of adding a second copy. Only `claude-code` and `codebuddy` keep the cwd out of the hash, since they store one file per project directory; for `codex` / `cursor` / `workbuddy`, whose records are keyed globally, a session migrated before this change gets a different id when re-migrated and the earlier copy stays behind.
- `session rollback` without `--cwd` deletes every workspace's copy of the session, as its help promises, instead of only the first one `findSessionFile` happened to return.
- `session migrate` no longer presents its 10-entry picker as if the platform had only 10 sessions. The picker is paginated: `n` / `p` move between pages, numbering is global (page 2 starts at 11), Enter still cancels, and the header shows `page 1/2, 19 total`. `--all` (optionally `--limit <n>`) and a session-id prefix remain the non-interactive ways to reach older sessions.
- `session rollback --cwd` compares Codex rollout paths after resolving them, so it deletes the copy in the workspace you named instead of reporting "not found" and leaving it.
- `migrate --scrub` keeps an image block's local file path (the target can still read it); only archiving to the team repo drops it. Fidelity is now computed from what is actually written, so degraded blocks no longer count as preserved.
- `codebuddy-ide` no longer silently relabels a session's cwd with the directory passed to `readSession` when the global fallback finds the conversation in a different workspace; the cwd is reported as an `md5:` placeholder so archive keys stay honest.
- MCP `requires` is resolved from `PATH` (including Windows `PATHEXT`), so `teamai mcp inject` no longer skips servers such as `uvx` on Windows ([#540](https://github.com/Tencent/teamai-cli/pull/540), for [#539](https://github.com/Tencent/teamai-cli/issues/539)).
- GitHub organization import now propagates a failed user-list fallback through both `gh` and the direct token API, instead of reporting zero repositories and exiting successfully after both lookups fail. Successful empty lists and organization-to-user fallback remain unchanged.
- The GitHub and CNB providers resolve their CLI to a launchable absolute path and start it through cross-spawn, so on Windows they no longer answer "installed" while every call fails silently ([#520](https://github.com/Tencent/teamai-cli/pull/520)).
- `enabledAgents` now also gates CLI builtin deploy, CLAUDE.md-class injects, and last-pull skip-sync targets, so an already-installed tool outside the whitelist is not written to ([#510](https://github.com/Tencent/teamai-cli/issues/510)).
- `teamai status` counts rule files in subdirectories recursively ([#437](https://github.com/Tencent/teamai-cli/pull/437)).
- Codex Stop-phase contribution hints are deferred to the next prompt, so the host no longer rejects `additionalContext` ([#441](https://github.com/Tencent/teamai-cli/pull/441)).
- Agent version detection launches the agent CLI through cross-spawn, so on Windows an npm-installed agent CLI such as `codebuddy`, `claude` or `openclaw` (a `.cmd` shim) reports its version instead of an empty `agent_version`.

### 📝 Documentation

- Align the public usage guides, drop internal-only details, and cover the missing commands and configuration ([#442](https://github.com/Tencent/teamai-cli/pull/442)).
- Document `teamai projects` in the bilingual READMEs as the lead distribution control, including learnings isolation ([#490](https://github.com/Tencent/teamai-cli/pull/490), for [#487](https://github.com/Tencent/teamai-cli/issues/487)).

## [0.23.0](https://github.com/Tencent/teamai-cli/compare/v0.22.0...v0.23.0) (2026-09-08)

### ✨ Features

- Declarative team package management with npm and Claude plugin adapters, team distribution, install hints, and doctor checks; the shipped entry point is `teamai packages install` ([#380](https://github.com/Tencent/teamai-cli/pull/380), [#428](https://github.com/Tencent/teamai-cli/pull/428)).
- First-class Qoder and JoyCode support that preserves personal rules and native metadata ([#420](https://github.com/Tencent/teamai-cli/pull/420), [#413](https://github.com/Tencent/teamai-cli/pull/413)).
- ClawPro model configs can be synced, applied, and reported per tool ([#393](https://github.com/Tencent/teamai-cli/pull/393)).
- `contribute` supports Japanese course-correction prompts, and `sharing.contributeHint.enabled` turns the share hint off ([#431](https://github.com/Tencent/teamai-cli/pull/431), [#432](https://github.com/Tencent/teamai-cli/pull/432)).
- Plugin install commands substitute any scalar field ([#400](https://github.com/Tencent/teamai-cli/pull/400)).

### 🔧 Refactoring

- Project data moves into the `~/.teamai/projects/<slug>/` partition, unifying machine data, state, resource cache, and the worktree ownership model ([#397](https://github.com/Tencent/teamai-cli/pull/397), [#402](https://github.com/Tencent/teamai-cli/pull/402), [#406](https://github.com/Tencent/teamai-cli/pull/406)).
- The top-level `install` command from the prereleases is now `packages install` ([#428](https://github.com/Tencent/teamai-cli/pull/428)).

### 🐛 Bug Fixes

- Partition migration adds scope locks, clone race protection, a per-worktree MCP manifest, uninstall cleanup, and legacy ownership migration ([#414](https://github.com/Tencent/teamai-cli/pull/414), [#417](https://github.com/Tencent/teamai-cli/pull/417)).
- Fix project-scope recall configuration and the self-mode maintenance report paths and refresh ([#398](https://github.com/Tencent/teamai-cli/pull/398), [#401](https://github.com/Tencent/teamai-cli/pull/401)).
- Plugin install commands run with Bash, and an unclosed YAML frontmatter delimiter now warns ([#399](https://github.com/Tencent/teamai-cli/pull/399), [#409](https://github.com/Tencent/teamai-cli/pull/409)).
- Agent changes are compared using rendered native content, and commits in isolated worktrees skip repository hooks ([#411](https://github.com/Tencent/teamai-cli/pull/411), [#422](https://github.com/Tencent/teamai-cli/pull/422)).
- Codex token snapshots are kept per rollout, partial reports preserve existing counters, and MCP inventory is scoped to the current tool ([#423](https://github.com/Tencent/teamai-cli/pull/423), [#429](https://github.com/Tencent/teamai-cli/pull/429), [#433](https://github.com/Tencent/teamai-cli/pull/433)).
- push/pull unit tests no longer share the real `.sync-lock`, removing the parallel Vitest race ([#438](https://github.com/Tencent/teamai-cli/pull/438)).

### 📝 Documentation

- Align README and the usage guide with the product architecture, trim the agent instructions, and add Contributors ([#412](https://github.com/Tencent/teamai-cli/pull/412), [#415](https://github.com/Tencent/teamai-cli/pull/415), [#430](https://github.com/Tencent/teamai-cli/pull/430), [#434](https://github.com/Tencent/teamai-cli/pull/434)).

## [0.22.0](https://github.com/Tencent/teamai-cli/compare/v0.21.0...v0.22.0) (2026-09-02)

### ✨ Features

- Add the GitCode provider ([#376](https://github.com/Tencent/teamai-cli/pull/376)).
- Team-controlled commit co-author attribution across AI tools ([#365](https://github.com/Tencent/teamai-cli/pull/365)).
- Dashboard gains a knowledge base health report and collects CodeBuddy `toolReject`/`toolError` friction ([#368](https://github.com/Tencent/teamai-cli/pull/368), [#336](https://github.com/Tencent/teamai-cli/pull/336)).
- The wiki engine adds a WASM tree-sitter AST track for the code knowledge graph ([#304](https://github.com/Tencent/teamai-cli/pull/304)).
- The data layout gains an atomic lock and separates `projectAnchor` from `workspaceRoot` ([#387](https://github.com/Tencent/teamai-cli/pull/387)).

### 🐛 Bug Fixes

- Cursor rules are written as `.mdc` with derived frontmatter, and stale per-tool agent siblings are cleaned up ([#345](https://github.com/Tencent/teamai-cli/pull/345), [#349](https://github.com/Tencent/teamai-cli/pull/349)).
- Fix the project-scope doctor env path and Cursor SessionStart workspace root resolution ([#348](https://github.com/Tencent/teamai-cli/pull/348), [#353](https://github.com/Tencent/teamai-cli/pull/353)).
- push updates the open PR instead of opening duplicates, and `--skill` keeps other resources' open-PR records ([#350](https://github.com/Tencent/teamai-cli/pull/350), [#359](https://github.com/Tencent/teamai-cli/pull/359)).
- `import --dir` runs reconcile and deep enrichment, and init always deploys `team-wiki-codebase` ([#362](https://github.com/Tencent/teamai-cli/pull/362), [#358](https://github.com/Tencent/teamai-cli/pull/358)).
- hook-dispatch no longer blocks on a tty prompt, injection scope is unified, and project hooks are isolated across a shared home ([#366](https://github.com/Tencent/teamai-cli/pull/366), [#370](https://github.com/Tencent/teamai-cli/pull/370), [#377](https://github.com/Tencent/teamai-cli/pull/377)).
- pull reconciles a diverged team-repo clone without data loss ([#367](https://github.com/Tencent/teamai-cli/pull/367)).
- SKILL.md frontmatter handles CRLF, BOM, object values, and malformed metadata ([#378](https://github.com/Tencent/teamai-cli/pull/378), [#383](https://github.com/Tencent/teamai-cli/pull/383)).
- Fix vote/contribute hints clobbering each other, clipped KB Health labels, and repeated ClawPro binding prompts in worktrees ([#384](https://github.com/Tencent/teamai-cli/pull/384), [#389](https://github.com/Tencent/teamai-cli/pull/389), [#392](https://github.com/Tencent/teamai-cli/pull/392)).

### 🔧 CI/CD

- npm publishing moves to trusted publishing ([#381](https://github.com/Tencent/teamai-cli/pull/381)).

## [0.21.0](https://github.com/Tencent/teamai-cli/compare/v0.20.0...v0.21.0) (2026-08-27)

### ✨ Features

- Support generic private Git hosts and a GitLab provider for self-hosted instances ([#301](https://github.com/Tencent/teamai-cli/pull/301), [#307](https://github.com/Tencent/teamai-cli/pull/307)).
- OpenCode syncs skills, rules, subagents, and MCP in both scopes, and receives hooks as a native plugin ([#306](https://github.com/Tencent/teamai-cli/pull/306), [#326](https://github.com/Tencent/teamai-cli/pull/326)).
- Add DeepSeek Harness as a supported agent ([#319](https://github.com/Tencent/teamai-cli/pull/319)).
- local-agent can install and uninstall MCP servers over the HTTP sync channel ([#290](https://github.com/Tencent/teamai-cli/pull/290)).

### 🐛 Bug Fixes

- Harden Git/GitLab credentials: reject embedded credentials, keep the PAT out of clone URLs and MR fetches, and align the clone timeout ([#308](https://github.com/Tencent/teamai-cli/pull/308), [#314](https://github.com/Tencent/teamai-cli/pull/314)).
- Resolve the user home and the built-in agents directory consistently on Windows ([#309](https://github.com/Tencent/teamai-cli/pull/309), [#310](https://github.com/Tencent/teamai-cli/pull/310), [#324](https://github.com/Tencent/teamai-cli/pull/324)).
- Fix silent capability loss when upgrading from old versions, verify a cached clone's remote before reuse, and run `gf auth` from a neutral cwd ([#311](https://github.com/Tencent/teamai-cli/pull/311), [#329](https://github.com/Tencent/teamai-cli/pull/329), [#312](https://github.com/Tencent/teamai-cli/pull/312)).
- push carries `teamai.yaml` and role-scoped skill changes; pull preserves role isolation for tag subscriptions, keeps pending source config, and syncs newly available agent targets ([#323](https://github.com/Tencent/teamai-cli/pull/323), [#338](https://github.com/Tencent/teamai-cli/pull/338), [#337](https://github.com/Tencent/teamai-cli/pull/337), [#340](https://github.com/Tencent/teamai-cli/pull/340), [#343](https://github.com/Tencent/teamai-cli/pull/343)).
- uninstall removes managed agents and OpenClaw skills, and the "no workspace dir" warning is silenced when OpenClaw is absent ([#339](https://github.com/Tencent/teamai-cli/pull/339), [#347](https://github.com/Tencent/teamai-cli/pull/347)).
- Fix the invalid OpenCode agent configuration generated when recall is enabled ([#344](https://github.com/Tencent/teamai-cli/pull/344)).

### 🔒 Security

- Patch runtime advisories in `simple-git` and `js-yaml` ([#316](https://github.com/Tencent/teamai-cli/pull/316)).

### 🔧 CI/CD

- Prereleases publish to their own dist-tag and never to `latest` ([#317](https://github.com/Tencent/teamai-cli/pull/317)).

## [0.20.0](https://github.com/Tencent/teamai-cli/compare/v0.19.0...v0.20.0) (2026-08-20)

### ✨ Features

- Single-repo mode: a business repository can act as the team repository ([#292](https://github.com/Tencent/teamai-cli/pull/292)).
- recall expands keywords bilingually for cross-language retrieval ([#302](https://github.com/Tencent/teamai-cli/pull/302)).

### 🐛 Bug Fixes

- recall reports per-term coverage, and scoring defects, body truncation, and duplicate results are fixed ([#289](https://github.com/Tencent/teamai-cli/pull/289), [#297](https://github.com/Tencent/teamai-cli/pull/297), [#298](https://github.com/Tencent/teamai-cli/pull/298)).
- Guard the self/single-repo report flow against resetting the business repository ([#299](https://github.com/Tencent/teamai-cli/pull/299)).
- Fix the OpenClaw skill path, manifest enrichment import paths, and container agent id/version detection ([#295](https://github.com/Tencent/teamai-cli/pull/295), [#293](https://github.com/Tencent/teamai-cli/pull/293), [#291](https://github.com/Tencent/teamai-cli/pull/291)).
- TGit clone/fetch must use an OAuth token, never a REST-only PAT ([#287](https://github.com/Tencent/teamai-cli/pull/287)).

## [0.19.0](https://github.com/Tencent/teamai-cli/compare/v0.18.0...v0.19.0) (2026-08-06)

### 💥 Breaking Changes

- `teamai init` defaults to project scope and accepts the repository as a positional argument; user scope now requires `--scope user` ([#256](https://github.com/Tencent/teamai-cli/pull/256)).

### ✨ Features

- The local-agent sync/ack channel installs and uninstalls session hooks and runs `uninstall_teamai` ([#238](https://github.com/Tencent/teamai-cli/pull/238), [#249](https://github.com/Tencent/teamai-cli/pull/249), [#265](https://github.com/Tencent/teamai-cli/pull/265)).
- Add Hermes agent sync, hooks, and configuration support ([#269](https://github.com/Tencent/teamai-cli/pull/269)).
- Opt-in inheritance of user-scope resources while keeping scopes isolated by default ([#281](https://github.com/Tencent/teamai-cli/pull/281)).

### 🐛 Bug Fixes

- Simplify project-scope hook injection and dispatch, and skip injection safely when `/bin/sh` is absent ([#272](https://github.com/Tencent/teamai-cli/pull/272), [#274](https://github.com/Tencent/teamai-cli/pull/274)).
- WorkBuddy ephemeral directories no longer re-prompt for binding, and prompts are deduplicated per session ([#270](https://github.com/Tencent/teamai-cli/pull/270), [#271](https://github.com/Tencent/teamai-cli/pull/271)).
- Stop the command loop after uninstall, detect empty hooks residue, and improve recall's CJK inference, relevance threshold, and query quality ([#273](https://github.com/Tencent/teamai-cli/pull/273), [#276](https://github.com/Tencent/teamai-cli/pull/276), [#278](https://github.com/Tencent/teamai-cli/pull/278)).
- Share hints explain the friction that triggered them, and `codebase` drops a stale flag, stale help text, and Chinese strings ([#282](https://github.com/Tencent/teamai-cli/pull/282), [#268](https://github.com/Tencent/teamai-cli/pull/268)).

### ⚡ Performance

- Tighten the hook STDIN timeout, add error guards, and move pull to the background ([#275](https://github.com/Tencent/teamai-cli/pull/275)).

## [0.18.0](https://github.com/Tencent/teamai-cli/compare/v0.17.7...v0.18.0) (2026-07-30)

### ✨ Features

- Add the `mcp` resource: team-declared MCP servers merge into each AI tool's native format, with `teamai mcp list/inject/remove` ([#252](https://github.com/Tencent/teamai-cli/pull/252)).
- `teamai uninstall --agent <tool>` uninstalls a single tool and records the disabled state persistently ([#244](https://github.com/Tencent/teamai-cli/pull/244)).
- local-agent reads a unified `cmds[]` from the sync response ([#261](https://github.com/Tencent/teamai-cli/pull/261)).

### 🐛 Bug Fixes

- MR import tolerates malformed learning frontmatter, and workspace paths are normalized on case-insensitive filesystems ([#241](https://github.com/Tencent/teamai-cli/pull/241), [#243](https://github.com/Tencent/teamai-cli/pull/243)).
- Git-provider-only hints no longer leak to HTTP users or users without a matching remote, and total foreground hook time is bounded ([#247](https://github.com/Tencent/teamai-cli/pull/247), [#248](https://github.com/Tencent/teamai-cli/pull/248)).
- uninstall removes MCP servers before deleting the manifest and lists the removed servers in the summary ([#253](https://github.com/Tencent/teamai-cli/pull/253), [#254](https://github.com/Tencent/teamai-cli/pull/254)).
- `teamai list` covers every resource type, and env values are masked unless `--reveal` is passed ([#255](https://github.com/Tencent/teamai-cli/pull/255)).
- Improve project-scope MCP secret resolution, `requires` command validation, and remote server formats; GUI IDEs receive resolved variable values ([#258](https://github.com/Tencent/teamai-cli/pull/258), [#259](https://github.com/Tencent/teamai-cli/pull/259), [#262](https://github.com/Tencent/teamai-cli/pull/262), [#263](https://github.com/Tencent/teamai-cli/pull/263)).

## [0.17.7](https://github.com/Tencent/teamai-cli/compare/v0.17.6...v0.17.7) (2026-07-27)

### 💥 Breaking Changes

- Complete the move to the teamwiki knowledge graph, removing the old domains subsystem, legacy aggregate/codebase-lint, the hidden `domains drift` command, obsolete flags, and the old CI sync template ([#225](https://github.com/Tencent/teamai-cli/pull/225)).

### ✨ Features

- Add `teamai recall --check`, a side-effect-free relevance pre-check ([#234](https://github.com/Tencent/teamai-cli/pull/234)).
- codebase recall results include `Sources:` anchors to the source files ([#240](https://github.com/Tencent/teamai-cli/pull/240)).
- The local-agent binding prompt is enabled by default ([#237](https://github.com/Tencent/teamai-cli/pull/237)).

### 🐛 Bug Fixes

- pull still refreshes the CLAUDE.md recall block on the "Already synced" fast path ([#223](https://github.com/Tencent/teamai-cli/pull/223)).
- hooks inject/remove no longer create root directories for tools that are not installed, and a non-Git team repo directory is re-cloned ([#224](https://github.com/Tencent/teamai-cli/pull/224), [#236](https://github.com/Tencent/teamai-cli/pull/236)).

### ⚡ Performance

- PostToolUse local-agent sync runs in the background ([#231](https://github.com/Tencent/teamai-cli/pull/231)).

## [0.17.6](https://github.com/Tencent/teamai-cli/compare/v0.17.5...v0.17.6) (2026-07-22)

### 🐛 Bug Fixes

- Fix duplicate binding cards in the CloudStudio sandbox while keeping the workspace binding prompt ([#220](https://github.com/Tencent/teamai-cli/pull/220)).
- Reported workspaces are attributed to the AI tool that installed them, and tool root directories are created before installing workspace resources ([#221](https://github.com/Tencent/teamai-cli/pull/221), [#222](https://github.com/Tencent/teamai-cli/pull/222)).

## [0.17.5](https://github.com/Tencent/teamai-cli/compare/v0.17.4...v0.17.5) (2026-07-22)

### ✨ Features

- `teamai stats` adds `--by-repo` and `--by-time`, and `teamai session save` stores and pushes session summaries ([#193](https://github.com/Tencent/teamai-cli/pull/193), [#192](https://github.com/Tencent/teamai-cli/pull/192)).
- Add the CNB Git provider with interactive login and headless `CNB_TOKEN` auth ([#208](https://github.com/Tencent/teamai-cli/pull/208)).
- local-agent re-runs plugins when the backend-supplied commands change ([#209](https://github.com/Tencent/teamai-cli/pull/209)).

### 🐛 Bug Fixes

- Correct the TGit REST auth scheme and standardize on `TGIT_TOKEN` ([#210](https://github.com/Tencent/teamai-cli/pull/210), [#212](https://github.com/Tencent/teamai-cli/pull/212)).
- push clears its timeout timer, and CodeBuddy hooks no longer keep the event loop alive ([#211](https://github.com/Tencent/teamai-cli/pull/211), [#214](https://github.com/Tencent/teamai-cli/pull/214), [#218](https://github.com/Tencent/teamai-cli/pull/218)).
- The source manifest stores a Git baseline so imports are genuinely incremental ([#215](https://github.com/Tencent/teamai-cli/pull/215)).
- Workspace-scope resources install into project directories and are reported as a full snapshot ([#216](https://github.com/Tencent/teamai-cli/pull/216), [#219](https://github.com/Tencent/teamai-cli/pull/219)).

## [0.17.4](https://github.com/Tencent/teamai-cli/compare/v0.17.3...v0.17.4) (2026-07-20)

### ✨ Features

- The Stop hook asks for a citation when recall ran but no document was declared as used ([#181](https://github.com/Tencent/teamai-cli/pull/181)).
- local-agent installs, updates, runs, and uninstalls backend plugins, including path mapping ([#185](https://github.com/Tencent/teamai-cli/pull/185), [#186](https://github.com/Tencent/teamai-cli/pull/186), [#187](https://github.com/Tencent/teamai-cli/pull/187)).
- Add per-user skill exclusion in local config, applied during pull ([#194](https://github.com/Tencent/teamai-cli/pull/194)).
- Add secret redaction, and `contribute` scores contribution value from session friction ([#191](https://github.com/Tencent/teamai-cli/pull/191), [#204](https://github.com/Tencent/teamai-cli/pull/204)).
- local-agent workspace binding targets a project instead of a group ([#203](https://github.com/Tencent/teamai-cli/pull/203)).

### 🐛 Bug Fixes

- uninstall cleans the built-in recall agent, rule, and skills, and `agent_type` variants are normalized before reporting ([#183](https://github.com/Tencent/teamai-cli/pull/183), [#188](https://github.com/Tencent/teamai-cli/pull/188)).
- Avoid opening a duplicate import MR when only metadata changed ([#190](https://github.com/Tencent/teamai-cli/pull/190)).

## [0.17.3](https://github.com/Tencent/teamai-cli/compare/v0.17.2...v0.17.3) (2026-07-14)

### ✨ Features

- Add the HTTP local-agent lifecycle, project binding prompt, and WorkBuddy/CodeBuddy support ([#152](https://github.com/Tencent/teamai-cli/pull/152)).
- Git users can attach HTTP report/sync/ack sources via `source add-http/remove-http/list` ([#168](https://github.com/Tencent/teamai-cli/pull/168)).
- Add backend request logging, an update cache, a WorkBuddy hook timeout, and a binding-prompt toggle ([#166](https://github.com/Tencent/teamai-cli/pull/166), [#172](https://github.com/Tencent/teamai-cli/pull/172)).

### 🐛 Bug Fixes

- Fix the paths that prevented `contribute-check` hints from firing ([#160](https://github.com/Tencent/teamai-cli/pull/160)).
- Fix local-agent ids, install paths, resource naming, installed-resource scanning, version reporting, and log identity ([#161](https://github.com/Tencent/teamai-cli/pull/161), [#162](https://github.com/Tencent/teamai-cli/pull/162), [#167](https://github.com/Tencent/teamai-cli/pull/167), [#169](https://github.com/Tencent/teamai-cli/pull/169), [#170](https://github.com/Tencent/teamai-cli/pull/170), [#171](https://github.com/Tencent/teamai-cli/pull/171)).
- Scope resource install, uninstall, and hook injection strictly to the requesting tool, and fix hook routing and empty `hook_event_name` handling ([#174](https://github.com/Tencent/teamai-cli/pull/174), [#176](https://github.com/Tencent/teamai-cli/pull/176), [#177](https://github.com/Tencent/teamai-cli/pull/177), [#179](https://github.com/Tencent/teamai-cli/pull/179)).

### 🔧 Refactoring

- Remove the deprecated `/repo` HTTP team repository snapshot path ([#180](https://github.com/Tencent/teamai-cli/pull/180)).

## [0.17.2](https://github.com/Tencent/teamai-cli/compare/v0.17.1...v0.17.2) (2026-07-07)

### 🐛 Bug Fixes

- The team knowledge recall rule relaxes from `MUST` to `SHOULD` with three explicit skip conditions, and the TodoWrite reminder is softened to match ([#158](https://github.com/Tencent/teamai-cli/pull/158)).

## [0.17.1](https://github.com/Tencent/teamai-cli/compare/v0.17.0...v0.17.1) (2026-07-06)

### ✨ Features

- Knowledge base dual-count voting and automated maintenance: adoption detection, multi-device sync, confidence updates, promotion, and pruning ([#137](https://github.com/Tencent/teamai-cli/pull/137)).
- `teamai init --agent <name>` limits hook injection to the given tools and accumulates across runs ([#155](https://github.com/Tencent/teamai-cli/pull/155)).

### 🐛 Bug Fixes

- Coding CI triggers on `main`, and the default Vitest timeout is raised to reduce CI flakiness ([#149](https://github.com/Tencent/teamai-cli/pull/149), [#150](https://github.com/Tencent/teamai-cli/pull/150)).

## [0.17.0](https://github.com/Tencent/teamai-cli/compare/v0.16.9...v0.17.0) (2026-07-03)

### ✨ Features

- Add `teamai hooks list`, and unify team-declared and built-in hooks into one data model and reconcile flow ([#62](https://github.com/Tencent/teamai-cli/pull/62), [#65](https://github.com/Tencent/teamai-cli/pull/65)).
- Build a deterministic codebase knowledge pipeline, plus deep-enrich, graph-aware recall, and the `team-wiki-codebase` skill ([#55](https://github.com/Tencent/teamai-cli/pull/55), [#56](https://github.com/Tencent/teamai-cli/pull/56)).
- Support a git-free HTTP team source with API keys, machine identity, and hooks-driven agent status reporting ([#68](https://github.com/Tencent/teamai-cli/pull/68)).
- Dashboard and stats add Human Intervention, prompt counts, and token usage ([#70](https://github.com/Tencent/teamai-cli/pull/70), [#78](https://github.com/Tencent/teamai-cli/pull/78), [#122](https://github.com/Tencent/teamai-cli/pull/122)).
- Isolate user scope when project scope is installed, and add `tclaude`/`tcodex` plus native Codex hooks ([#77](https://github.com/Tencent/teamai-cli/pull/77), [#64](https://github.com/Tencent/teamai-cli/pull/64), [#103](https://github.com/Tencent/teamai-cli/pull/103)).
- Recall becomes progressive route → context → lookup retrieval with G-document routing and multi-hop analysis ([#102](https://github.com/Tencent/teamai-cli/pull/102)).
- MR import supports incremental updates from a facts cache, and import gains structured progress and English-only output ([#112](https://github.com/Tencent/teamai-cli/pull/112), [#117](https://github.com/Tencent/teamai-cli/pull/117)).
- Recall can be toggled by a team default with a local override ([#126](https://github.com/Tencent/teamai-cli/pull/126)).

### 🐛 Bug Fixes

- Fix TGit argument quoting, CodeBuddy tool-name normalization, batch import races, and path traversal ([#60](https://github.com/Tencent/teamai-cli/pull/60), [#66](https://github.com/Tencent/teamai-cli/pull/66), [#67](https://github.com/Tencent/teamai-cli/pull/67), [#74](https://github.com/Tencent/teamai-cli/pull/74)).
- Fix batches of recall, knowledge graph, reconcile, and scope isolation defects ([#91](https://github.com/Tencent/teamai-cli/pull/91), [#97](https://github.com/Tencent/teamai-cli/pull/97), [#98](https://github.com/Tencent/teamai-cli/pull/98)).
- Fix Dashboard prompt/token counts and duplicate dispatch, and fix project-scope usage/digest reporting ([#105](https://github.com/Tencent/teamai-cli/pull/105), [#107](https://github.com/Tencent/teamai-cli/pull/107), [#108](https://github.com/Tencent/teamai-cli/pull/108), [#109](https://github.com/Tencent/teamai-cli/pull/109), [#111](https://github.com/Tencent/teamai-cli/pull/111), [#118](https://github.com/Tencent/teamai-cli/pull/118)).
- doctor, init, hooks, and built-in skill deployment skip targets that are absent or disabled ([#116](https://github.com/Tencent/teamai-cli/pull/116), [#128](https://github.com/Tencent/teamai-cli/pull/128), [#135](https://github.com/Tencent/teamai-cli/pull/135)).
- Version comparison handles prerelease identifiers correctly ([#147](https://github.com/Tencent/teamai-cli/pull/147)).

### 🔧 Refactoring

- Decommission the old `teamai-wiki` skill and the `wiki/` resource type ([#90](https://github.com/Tencent/teamai-cli/pull/90)).
- Remove the auto-recall PostToolUse hook in favor of the `teamai-recall` subagent ([#106](https://github.com/Tencent/teamai-cli/pull/106)).

## [0.16.9](https://github.com/Tencent/teamai-cli/compare/v0.16.8...v0.16.9) (2026-06-25)

### ✨ Features

- Add `teamai ci extract-mr`: extract learning and codebase suggestions from an MR/PR, with comment, write, and reaction-based rejection modes ([#36](https://github.com/Tencent/teamai-cli/pull/36), [#39](https://github.com/Tencent/teamai-cli/pull/39)).
- `teamai doctor` adds `gh` CLI install and login checks for the GitHub provider ([#45](https://github.com/Tencent/teamai-cli/pull/45)).

### 🐛 Bug Fixes

- `uninstall` cleans every TeamAI section from CLAUDE.md ([#33](https://github.com/Tencent/teamai-cli/pull/33)).
- Values written to `env.sh` are shell-quoted ([#40](https://github.com/Tencent/teamai-cli/pull/40)).
- Remove project-scope hooks left behind in user-level tool settings ([#44](https://github.com/Tencent/teamai-cli/pull/44)).

## [0.16.8](https://github.com/Tencent/teamai-cli/compare/v0.16.7...v0.16.8) (2026-06-18)

### ✨ Features

- Add knowledge import and codebase maintenance covering local directories, workspaces, MR/PR, iWiki, repository lists, and organization-wide imports ([#28](https://github.com/Tencent/teamai-cli/pull/28)).
- Add the `agents` resource and the built-in `teamai-recall` subagent, plus TodoWrite and merged-MR hints ([#28](https://github.com/Tencent/teamai-cli/pull/28)).
- `contribute-check` adds knowledge gap awareness, recall quality scoring, and git-commit down-weighting ([#30](https://github.com/Tencent/teamai-cli/pull/30)).

## [0.16.7](https://github.com/Tencent/teamai-cli/compare/v0.16.6...v0.16.7) (2026-06-12)

### ✨ Features

- Merge the TeamAI commands for one hook event into a single `hook-dispatch` process ([`be158d4`](https://github.com/Tencent/teamai-cli/commit/be158d4)).
- The first session after an upgrade migrates legacy standalone hooks to the dispatch format ([`b0edb75`](https://github.com/Tencent/teamai-cli/commit/b0edb75)).
- `teamai init` shows the actual user/project storage paths before asking for a scope ([`843ed79`](https://github.com/Tencent/teamai-cli/commit/843ed79)).

## [0.16.6](https://github.com/Tencent/teamai-cli/compare/v0.16.5...v0.16.6) (2026-05-27)

### 🐛 Bug Fixes

- The release pipeline moves to Node.js 22, and `NPM_TOKEN` auth is restored after the OIDC trusted publisher attempt so npm publishing works.

## [0.16.5](https://github.com/Tencent/teamai-cli/compare/v0.16.4...v0.16.5) (2026-05-27)

### ✨ Features

- An environment variable disables wiki pull, push, and built-in skill deployment, and `status` shows the disabled state ([#22](https://github.com/Tencent/teamai-cli/pull/22)).

### 🐛 Bug Fixes

- Unify wiki skill path resolution and `teamai push` scope logic, fixing wrong paths under project scope ([#15](https://github.com/Tencent/teamai-cli/pull/15)).

## [0.16.4](https://github.com/Tencent/teamai-cli/compare/v0.16.3...v0.16.4) (2026-05-19)

### 💥 Breaking Changes

- The wiki moves from per-agent directories to a shared location: `~/.teamai/wiki/` for user scope and `<projectRoot>/.teamai/wiki/` for project scope ([#9](https://github.com/Tencent/teamai-cli/pull/9), !186).

### 🐛 Bug Fixes

- Exclude a nested `.git` when copying skills so no gitlink/submodule is created ([#12](https://github.com/Tencent/teamai-cli/pull/12)).
- Disable file-level parallelism in the GitHub E2E run, fixing the missing `dist/index.js` caused by concurrent cleanup ([#5](https://github.com/Tencent/teamai-cli/pull/5)).

### 📝 Documentation

- English is the default README on GitHub, and the Chinese version moves to `README.zh-CN.md` ([#2](https://github.com/Tencent/teamai-cli/pull/2), [#3](https://github.com/Tencent/teamai-cli/pull/3), [#4](https://github.com/Tencent/teamai-cli/pull/4)).

## [0.16.3](https://github.com/Tencent/teamai-cli/compare/v0.16.2...v0.16.3) (2026-05-09)

### 🐛 Bug Fixes

- pull filters rules by the current role's knowledge namespaces; root-level rules are always kept, and everything syncs when no role is configured (!182).

### 🔧 Refactoring

- Normalize npm package metadata: drop the redundant `./` in the `bin` path and standardize the repository URL.

### 📝 Documentation

- Update the project tagline to "The team harness for AI agents" (!180, !181, !184).

## [0.16.2](https://github.com/Tencent/teamai-cli/compare/v0.16.1...v0.16.2) (2026-05-01)

### ⚡ Performance

- Optimize Stop hooks: shorten the update timeout, add a `contribute-check` fast path and score cache, and lower the Dashboard JSONL compaction threshold (!176).

## [0.16.1](https://github.com/Tencent/teamai-cli/compare/v0.16.0...v0.16.1) (2026-04-29)

### 🐛 Bug Fixes

- Ensure `SKILL.md` frontmatter during pull and built-in skill deployment so Codex does not refuse to load them (!177).

### 📝 Documentation

- Update to the Tencent MIT License, remove ROADMAP/TODOS, and add open-source badges plus a full English README (!170, !171, !172, !174, !175).

## [0.16.0](https://github.com/Tencent/teamai-cli/compare/v0.15.0...v0.16.0) (2026-04-27)

### 💥 Breaking Changes

- `teamai list` now shows both the team repository and installed agents; `--source repo` restores the old behavior (!162).

### ✨ Features

- The provider for a bare `owner/repo` is inferred from the installed package name, and `TEAMAI_DEFAULT_PROVIDER` overrides it (!161).
- Add the built-in `/wiki` skill with multi-source ingestion, incremental updates, query, check, and export (!117).
- `teamai list` adds `--source` and `--agent`, plus the `teamai skill list/show` commands (!162).
- `teamai.yaml` adds a team-level `autoUpdate` policy, and `teamai push --skill` supports force-push and recursive skill scanning (!164, !167).

### 🐛 Bug Fixes

- Complete wiki repository push, failure rollback, remove, and tombstone cleanup (!163).
- Fix built-in wiki skill detection, hidden/workspace directory scanning, and false "modified" reports (!168, !169).

## [0.15.0](https://github.com/Tencent/teamai-cli/compare/v0.14.4...v0.15.0) (2026-04-20)

### 💥 Breaking Changes

- The default provider for a bare `owner/repo` becomes GitHub; TGit users need a full URL or an explicit provider (!156).
- The public package is `teamai-cli`; internal tnpm releases restore the `@tencent/teamai-cli` name (!156).

### ✨ Features

- Add the GitHub provider with `gh` / `GITHUB_TOKEN` auth, clone, repository creation, and pull requests (!156).
- Add dual-channel npm/tnpm publishing, and let the update check pick the registry from the package name (!156).

### 🐛 Bug Fixes

- Detect `main`/`master` dynamically, fixing GitHub push, branch cleanup, and PR creation (!156).
- `doctor` reads project-scope config first, and `source add` clones through the matching provider (!156).

### 🔧 CI/CD

- GitHub Actions adds a Node 20/22 × Ubuntu/macOS matrix and E2E coverage for the main commands; Coding CI is hardened to match (!157, !158).

## [0.14.4](https://github.com/Tencent/teamai-cli/compare/v0.14.3...v0.14.4) (2026-04-17)

### ✨ Features

- Dashboard cards show the AI output, first prompt, and last prompt by default, with Markdown rendering (!153, !154).
- Session states become `AI Working`, `Your Turn`, and `Ended` (!153).

### 🐛 Bug Fixes

- push syncs teammates' updates before scanning while keeping real local edits, so resources are no longer reported as modified (!152).
- Dashboard cards sort stably by total runtime (!151).

## [0.14.3](https://github.com/Tencent/teamai-cli/compare/v0.14.2...v0.14.3) (2026-04-17)

### 🐛 Bug Fixes

- The Stop hook waits for user input and monitors the AI tool process, ending the session only after that process exits (!149).
- The CodeBuddy team instruction path is corrected from `.codebuddy/CLAUDE.md` to `.codebuddy/CODEBUDDY.md` (!150).

## [0.14.2] (2026-04-16)

### 🐛 修复

- **pull role filtering**: 修复当团队无 `tags.yaml` 或用户无 tag 订阅时，`teamai pull` 同步角色外命名空间 skills 的问题 (!148)

## [0.14.0] (2026-04-16)

### ✨ 新功能

- **跨团队 Skill 订阅（Cross-team Source）**：`teamai source add/remove/list/browse` 订阅其他团队的公共 skill 仓库，pull 时自动同步订阅源的 skills (!141)
  - `teamai source add <repo> [--name <alias>]` — 添加订阅源
  - `teamai source remove <name>` — 移除订阅源并清理其 skills
  - `teamai source list` — 列出已配置的订阅源
  - `teamai source browse <name>` — 浏览订阅源的公共 skills
- **团队文化注入（Culture Engine Phase 1）**：在团队仓库创建 `culture.md`，`teamai pull` 时自动编译并注入到各 AI 工具的 `CLAUDE.md` 中 (!84)
  - 支持 YAML frontmatter 定义公司/团队信息（name, mission, vision, values, goals）
  - Markdown body 部分作为团队文化指引正文注入
  - 通用 CLAUDE.md section 注入工具（`utils/claudemd.ts`），被 rules 和 culture 共用
- **Uninstall 命令**：`teamai uninstall [--force]` 智能清理所有 teamai 管理的资源（hooks、CLAUDE.md 块、skills、rules、env、docs、~/.teamai/），保留用户自建内容，支持 `--dry-run` 预览 (!137)
- **Dashboard 全生命周期会话展示**：dashboard 新增完整 session 生命周期追踪，支持展开查看会话详情（prompt 摘要、工具调用序列、时间线） (!140)
- **codex-internal 工具支持**：hooks 注入和资源同步新增对 codex-internal 的适配，与 claude-internal 同等待遇 (!143)
- **CLAUDE.md 团队知识库引用**：pull 时自动在 CLAUDE.md 中添加 `~/.teamai/learnings/` 目录引用，AI 工具可直接发现团队知识库 (!139)
- **Init 非交互模式**：新增 `--role <id>` 和 `--force` 参数，支持完全非交互式初始化，适合 CI/CD 和 AI agent 自动化 (!138)
  - `teamai init --repo owner/repo --scope user --role hai_dev --force`
  - 非 TTY 环境下自动使用默认值，不再 hang
- **共享 Prompt 工具**：统一 6 个模块（init/uninstall/update/remove/push/roles-cmd）的 readline 实现为单例模式，修复管道输入兼容性问题 (!138)
- **Push 交互式命名空间选择**：推送新 skill 时，CLI 自动检测团队仓库中的命名空间并提供交互式选择，无需手动指定 `--role` (!128)
  - 有 `primaryRole` 时，从 manifest 展开可用 namespace 列表
  - 无 `primaryRole` 时，自动扫描团队仓库目录结构
  - 单一命名空间时自动选中，`--silent` 模式下使用默认值
- **Push 自动注入 YAML Frontmatter**：推送 skill 时自动检查 `SKILL.md`，缺少 `name`/`description` frontmatter 则自动补全 (!130)
  - 从目录名推导 `name`，从第一个标题或有意义文本行推导 `description`
  - 已有完整 frontmatter 的文件不做任何修改

### 🐛 修复

- **Pull cache 失效修复**：切换 role 后自动清理过期 skills 缓存，确保新角色立即生效 (!142)
- **Learnings 改为扁平共享模型**：learnings 不再按角色 namespace 隔离，全团队共享 (!126)
- **Push role 模式过滤修正**：修复 role 模式下误显示非允许命名空间 skill 的问题 (!127)
- **Push 支持无 role 的 namespaced 仓库**：无 `primaryRole` 配置时也能正确推送到有命名空间结构的团队仓库 (!129)
- **Votes 不再阻塞 push**：votes 改为本地存储（`~/.teamai/votes/`），由 `teamai pull` 的 auto-report 统一同步到团队仓库，不再直接写入 repo 导致脏文件阻塞 git 操作 (!131)
- **Pull 跳过未安装的 AI 工具**：pull 时检测工具是否已安装，跳过未安装工具，不再创建多余的空目录 (!132)
- **Team repo 自动恢复**：push/pull 前自动检测并恢复 team repo 的脏状态（unmerged 文件、残留 push 分支），使用 `git reset --hard` + 切回 master (!133, !134)
- **Auto-recall 误判修复**：修复源代码中的错误关键词被 auto-recall 误判为运行时错误触发搜索的问题 (!135)

## [0.13.2](https://git.woa.com/teamai/teamai-cli/compare/v0.13.1...v0.13.2) (2026-04-10)

### 🐛 修复

- 修复 Cursor hooks.json 中残留已废弃的 `userPromptSubmit` 事件 key 导致 "Invalid hooks.json" 报错的问题 (!122)

## [0.13.3](https://git.woa.com/teamai/teamai-cli/compare/v0.13.2...v0.13.3) (2026-04-10)

### ✨ 新功能

- **Roles CRUD 命令**：新增 `teamai roles add/remove/update`，管理员无需手动编辑 YAML 即可管理团队角色 (!125)
  - `teamai roles add <id> --namespaces <ns> [-d <desc>]` — 添加角色
  - `teamai roles remove <id>` — 删除角色
  - `teamai roles update <id> --add-namespaces/--remove-namespaces` — 修改角色

### 🐛 修复

- **Pull 安全降级**：成员配置的角色被删除后，pull 不再崩溃，改为 warn + 回退全量同步 (!125)
- **Push namespace 解析**：从 manifest 读取实际 namespace 列表，不再错误地将 role id 当作 namespace (!125)

### 🔧 重构

- 抽出 `pushManifestChange()` 和 `pullLatest()` 共用函数，消除 `rolesInit` 中的重复代码 (!125)
- 新增 `saveRolesManifest()` 含写前校验，防止写入非法 manifest (!125)

---

## [0.13.1](https://git.woa.com/teamai/teamai-cli/compare/v0.11.2...v0.13.1) (2026-04-09)

### ✨ 新功能

- **Roles 管理**：新增 `teamai roles` 命令组（`init`/`list`/`set`），支持团队角色的创建、列举和切换 (!113)
- **Role-aware Skill 同步**：`teamai pull/push` 支持按角色过滤 skill，不同角色看到不同的技能集 (!100)
- **Local Pushignore**：skill 目录支持 `.pushignore` 文件，push 时自动排除不需要同步的本地文件 (!114)
- **Marketplace 自动刷新**：skill push/remove 后自动刷新 `.codebuddy-plugin/marketplace.json`，兼容 CodeBuddy 插件市场 (!119)

### 🐛 修复

- 修复 roles manifest 缺失时 `teamai init` role 选择报错的问题 (!112)
- 修复 auto-recall 对自身输出产生递归误报的问题 (!111)
- 修复 auto-recall 搜索精度不足，新增 title/tag 匹配要求，跳过只读命令 (!104)
- 修复 Stop hook 使用错误的 output schema（`hookSpecificOutput` → `stopReason`）(!107, !108)

### ⚡ 性能优化

- **Team Repo 同步加速**：当 team repo HEAD 未变化时跳过资源同步，避免无意义的文件扫描 (!110)
- **Auto-recall 精准匹配**：matcher 从通配符 `*` 收窄为 4 个精确工具，减少不必要的触发 (!106)

### ♻️ 重构

- 统一 recall 机制 — hook 搜索工具，删除 session-recall 和 recall rule (!102)
- `contribute-check` 从 PostToolUse hook 迁移到 Stop hook，减少每次工具调用的开销 (!103)
- `role bucket` 重命名为 `namespace`，语义更清晰 (!105)

### 📝 文档

- 添加 CLAUDE.md 项目说明和发布流程 (!97)
- 文档中 tnpm 替换为标准 npm + --registry (!118)

---

## [0.9.1](https://git.woa.com/teamai/teamai-cli/compare/v0.9.0...v0.9.1) (2026-03-30)

### 🔧 修复 debug.log 始终为空的问题

`~/.teamai/debug.log` 现在能正确记录所有 hook 运行时的调试和错误信息，方便排查 teamai 后台行为。

#### 问题根因

Hook 命令通过 `2>>~/.teamai/debug.log` 捕获 stderr，但代码中所有日志（包括错误）都写到 stdout（`console.log`），且 `--verbose` 默认关闭——三重静默导致 debug.log 永远为空。

#### 修复方案

- **File Transport**：所有 `log.debug()` 和 `log.error()` 调用现在同时写入 `~/.teamai/debug.log`，不再依赖 shell 的 stderr 重定向
- **ISO 时间戳**：每行日志带 `2026-03-30T06:32:14.123Z [DEBUG]` 格式前缀
- **错误级别拆分**：catch 块中的失败信息从 `log.debug` 改为 `log.error`，方便 `grep ERROR ~/.teamai/debug.log` 快速定位问题
- **自动 Rotation**：debug.log 超过 5MB 自动轮转为 `debug.log.1`，总占用不超过 10MB
- **同步写入**：使用 `appendFileSync` 确保短命 hook 进程不丢日志

#### 使用方式

```bash
# 查看最近的调试日志
tail -20 ~/.teamai/debug.log

# 快速找错误
grep ERROR ~/.teamai/debug.log
```

---

## [0.9.0](https://git.woa.com/teamai/teamai-cli/compare/v0.8.1...v0.9.0) (2026-03-29)

### 🔌 内置规则自动部署 — AI 工具零配置接入团队知识库

`teamai pull` 现在会自动将 CLI 内置的 AI 规则（rules）部署到所有已安装的 AI 工具目录中，**团队成员无需手动配置**，pull 一次即可让 Claude Code / Cursor 等工具自动搜索团队知识库。

#### 工作原理

1. `teamai pull` 执行时，自动检测已安装的 AI 工具（Claude Code、Cursor 等）
2. 将内置规则写入各工具的 `rules/` 目录：
   - `~/.claude/rules/teamai-recall.md`
   - `~/.claude-internal/rules/teamai-recall.md`
   - `~/.cursor/rules/teamai-recall.md`
3. 规则内容随 CLI 版本更新，每次 pull 自动同步最新版本

#### 首个内置规则：`teamai-recall`

该规则指导 AI 在遇到错误、部署问题或不熟悉的模式时，**先搜索团队知识库**再从零开始解决：

```bash
teamai recall "API timeout retry"
teamai recall "K8s OOM pod restart"
```

#### 设计要点

- **零配置** — pull 即生效，团队成员不需要手动复制规则文件
- **跳过未安装工具** — 自动检测，只部署到已安装的 AI 工具
- **与团队规则隔离** — `teamai push` 不会误将内置规则推送到团队仓库
- **可扩展** — 后续可轻松添加更多内置规则

#### 完善知识飞轮闭环

```
contribute(写入) → pull(同步+索引+部署规则) → AI 自动 recall(搜索) → upvote(投票)
                                    ↑ NEW
```

## [0.8.1](https://git.woa.com/teamai/teamai-cli/compare/v0.8.0...v0.8.1) (2026-03-28)

### Digest 隐私改进 + Skill 动态展示

#### 隐私改进

* **移除 digest 中的个人可推断信息** — `(142 uses by 3 member(s))` → `(142 uses)`，小团队中不再能反推谁用了什么
* **移除 skill 推荐中的百分比** — `used by 57% of team` → `popular with your team`，同理保护隐私

#### 新功能

* **Digest 新增 Skill 动态** — `teamai digest` 现在展示近 7 天新增和更新的 Skill
  - 🆕 New Skills This Week — 新创建的 skill，显示作者
  - 🔄 Recently Updated Skills — 有内容更新的 skill
  - 数据来源：team repo 的 git log，零额外配置

#### 示例

```
🆕 New Skills This Week:
  • hai-gpu-sold-report (by jeffyxu)
  • hai-prod-db (by keitewang)

🔄 Recently Updated Skills:
  • tke-deploy
  • hai-deploy-quick
  • tapd-tech-design
```

## [0.8.0](https://git.woa.com/teamai/teamai-cli/compare/v0.7.1...v0.8.0) (2026-03-28)

### 🧠 Git-Native Memory — 团队知识回忆系统

借鉴 [vectorize-io/hindsight](https://github.com/vectorize-io/hindsight) 的 retain/recall 记忆模型，为 teamai 补全知识飞轮的"读出路径"。之前通过 `/teamai-share-learnings` 贡献的经验文档写了没人看，现在 AI 可以通过 `teamai recall` 自动搜索和引用。

**知识飞轮闭环：** `contribute(写入) → pull(同步+索引) → recall(搜索) → upvote(投票) → 排序优化`

#### 新功能

* **`teamai recall <query>`** — 搜索团队知识库，返回按相关性排名的结果 ([!81](https://git.woa.com/teamai/teamai-cli/-/merge_requests/81))
* **Pull 自动同步 learnings** — `teamai pull` 现在会同步 `learnings/` 目录到本地，并自动重建搜索索引
* **Hybrid 中英文搜索** — Intl.Segmenter 拆分英文词 + CJK bigrams 捕捉中文复合词（如"超时""排查"），解决纯 Segmenter 把中文拆成单字的问题
* **搜索自动投票** — recall 返回结果时自动为文档投票（`votes/<user>.yaml`），好文档随时间自然浮到顶部
* **Frontmatter 标准化** — SKILL.md 模板要求 AI 生成的文档包含 `title/author/date/tags` YAML frontmatter，提升搜索精准度

#### 搜索评分规则

| 匹配类型 | 分值 | 说明 |
|----------|------|------|
| 标题命中 | ×3 | frontmatter title 中的词匹配 |
| 标签命中 | ×2 | frontmatter tags 中的词匹配 |
| 正文命中 | ×1 | 文档正文（前 2000 字）中的词匹配 |
| 投票加分 | +0.5/票 | 每票 +0.5，上限 5 分 |

#### 示例

```bash
$ teamai recall "fuse 端口"
--- [teamai:recall:start] --- (1 result)

[1/1] MR 审查发现 FUSE 端口冲突 Bug 及 UpdateInferService 接口测试验证 ★1
Author: jeffyxu | Date: 2026-03-28 | Score: 18.5
Tags: troubleshooting, code-review, tdd, hai_flow, fuse, k8s
File: ~/.teamai/learnings/mr审查发现fuse端口冲突bug及...md

--- [teamai:recall:end] ---
```

#### 技术细节

| 文件 | 说明 |
|------|------|
| `src/utils/search-index.ts` | 搜索引擎核心：hybrid tokenize, buildIndex, loadIndex, search |
| `src/recall.ts` | recall CLI 命令 + autoUpvote |
| `src/types.ts` | LearningDoc, SearchIndex, UserVotes 类型 |
| `src/pull.ts` | learnings 同步 + 索引重建（内联实现，不继承 ResourceHandler） |
| `src/team-push.ts` | auto-report 扩展：投票数据随 pull 捎带推送 |

**测试：** 29 个新测试，全量 444 通过。
**设计文档：** `docs/designs/git-native-memory.md`

## [0.7.1](https://git.woa.com/teamai/teamai-cli/compare/v0.7.0...v0.7.1) (2026-03-28)

### 改进 contribute 经验分享系统

**目录重命名：** `ai-docs/` → `learnings/`，语义更清晰。

**smartScore 评分修复：** 之前的评分逻辑导致提醒从未触发（13 个 session，0 个达标）。
- 新增 toolCount 梯度维度（30→10, 50→15, 80+→20，max 20 分）
- Skill/Error 权重从 25 分降至 15 分（大多数有价值 session 不一定用到）
- 阈值从 60 降至 35
- 真实数据验证：7 个历史 session 中 6 个可触发（之前 0 个）

**文件名格式：** `data-<slug>-<random>.md` → `<slug>-<date>-<random>.md`，加入日期便于辨识。

**中文文档模板：** SKILL.md 改为中文模板，AI 生成的经验文档默认中文撰写。

**测试：** 新增 2 个测试用例（toolCount gradient + 典型 session 集成），全量 12 个 contribute-check 测试通过。

## [0.7.0](https://git.woa.com/teamai/teamai-cli/compare/v0.6.2...v0.7.0) (2026-03-28)

### 🚀 `teamai hooks` 子命令 + update 钩子刷新修复

CLI 升级后新钩子永远无法自动注入的 bug 终于修复。根因：`update.ts` 在 `npm install -g` 后直接调用内存中的 `injectHooksToAllTools()`，但 Node.js 进程仍加载旧版代码，新版代码在磁盘上却不会被重新加载。

**新命令：**
- `teamai hooks inject` — 将 teamai 钩子注入所有 AI 工具的 settings 文件（支持 `--silent` 静默模式）
- `teamai hooks remove` — 从所有 AI 工具的 settings 文件中移除 teamai 钩子

**Bug Fix：**
- `teamai update` 安装新版后，改为 spawn `teamai hooks inject --silent` 子进程，确保加载磁盘上的新版代码，而非旧进程内存中的过时代码

**Doctor 增强：**
- `teamai doctor` 钩子检查从只检查 `pull` / description prefix 改为校验全部 6 个子命令（pull, update, track, track-slash, dashboard-report, contribute-check）
- 缺失子命令时建议运行 `teamai hooks inject`

**新 CLI 命令：**
| Command | Description |
|---------|-------------|
| `teamai hooks inject` | 注入 teamai 钩子到所有 AI 工具 settings |
| `teamai hooks remove` | 移除所有 AI 工具 settings 中的 teamai 钩子 |

**测试：**
- 新增 11 个测试用例（hooks-cmd 7 + doctor 4），全量 413 测试通过

**For Existing Users：**
无需手动操作。下次 `teamai update` 时新版代码会正确刷新钩子。如需手动修复，运行 `teamai hooks inject`。

### [0.6.2](https://git.woa.com/teamai/teamai-cli/compare/v0.6.1...v0.6.2) (2026-03-27)


### Improvements

* **contribute-check**: rename `hinted` → `evaluated`, add `smartScore` field ([!78](https://git.woa.com/teamai/teamai-cli/-/merge_requests/78))
  - `hinted` 语义不准确（实际含义是"已评估"而非"已提示用户"），重命名为 `evaluated`
  - 新增 `smartScore` 字段，持久化评估分数便于排查 session 为何未触发 hint
  - `readContributeState` 向后兼容旧格式，自动迁移 `hinted` → `evaluated`
  - Cursor 端补上遗漏的 `contribute-check` hook

### [0.6.1](https://git.woa.com/teamai/teamai-cli/compare/v0.6.0...v0.6.1) (2026-03-27)


### Bug Fixes

* **contribute-check**: per-session state files to prevent multi-window overwrite ([!77](https://git.woa.com/teamai/teamai-cli/-/merge_requests/77))
  - `contribute-state.json` 单文件被多窗口互相覆盖，toolCount 反复归零
  - 改为 `~/.teamai/sessions/{sessionId}.json`，每个 session 独立文件，零竞争
  - 写入时自动清理超过 24h 的旧 session 文件
  - `CONTRIBUTE_BASE_THRESHOLD` 从 100 降到 50，匹配实际 session 工具调用分布

## [0.6.0](https://git.woa.com/teamai/teamai-cli/compare/v0.5.2...v0.6.0) (2026-03-27)

### 🚀 Session 经验自动分享

AI coding session 中使用超过 100 次工具调用时，系统智能评估 session 价值并提示用户分享经验给团队。

**工作原理：**

```
AI coding session
    │
    ▼  PostToolUse hook 每次工具调用自动计数（~1ms）
    │
    ├─ < 100 次 → 静默计数
    │
    ▼  达到 100 次 → 智能评分
    │
    ├─ 分数不够（只是重复调用同一个工具）→ 不打扰
    │
    ▼  分数达标（工具多样、用了 skill、有错误重试、session 够长）
    │
    AI 提示："本次 session 内容丰富，建议运行 /teamai-share-learnings 分享经验"
    │
    ▼  用户同意 → AI sub-agent 生成摘要 → push 到团队仓库 ai-docs/
```

**新命令：**
- `teamai contribute --file <path> --title <title>` — 将经验文档推送到团队仓库 `ai-docs/` 目录
- `teamai contribute-check --stdin` — hook 内部使用，智能阈值检测

**内置 Skill：**
- `/teamai-share-learnings` — AI sub-agent 总结 session 经验并推送到团队仓库
- 随 `teamai pull/init` 自动部署到本地，CLI 升级时 skill 内容跟着更新
- `teamai push` 自动排除内置 skill，不会推到团队 repo

**智能评分机制：**
- 工具多样性（用了多少种不同工具）— 最高 30 分
- Skill 使用（触发了复杂工作流）— 25 分
- 错误和重试（踩坑经验更有价值）— 25 分
- Session 时长（> 30 分钟）— 20 分
- 总分 ≥ 60 才触发提示

**性能设计：**
- 两层检测：前 99 次只读写小 JSON state 文件（~1ms），不读 events.jsonl
- 达到 100 次时一次性读取 events.jsonl 做智能评估
- 每个 session 最多提示一次（去重），用户可忽略

**技术细节：**
- 新增 `contribute-check.ts`（阈值检测 + STDOUT hint）、`contribute.ts`（push 命令）、`builtin-skills.ts`（内置 skill 自动部署）
- 修改 `hooks.ts`（新增 PostToolUse contribute-check hook）、`pull.ts`/`init.ts`（内置 skill 部署）
- 15 个新单测 + 更新现有 hooks 测试

### [0.5.2](https://git.woa.com/teamai/teamai-cli/compare/v0.5.1...v0.5.2) (2026-03-26)

### Bug Fixes

* clean up stale local rule files during pull (merge request !71) ([30a4662](https://git.woa.com/teamai/teamai-cli/commit/30a466271394b2a7b2ca3d229aada3ea8cb57f17))
  - `teamai pull` 现在会自动清理本地已从 team repo 删除的 rule 文件
  - 之前从 team repo 删除 rule 后，本地 `~/.claude/rules/` 等目录会残留过期副本
  - 清理逻辑：对比本地 `.md` 文件与 team repo，删除上游已不存在的文件
  - 自动清理删除后留下的空子目录
  - 仅影响 `.md` 文件，其他文件类型不受影响
  - 新增 5 个测试用例覆盖各种清理场景

## [0.5.1](https://git.woa.com/teamai/teamai-cli/compare/v0.5.0...v0.5.1) (2026-03-25)

### Bug Fixes

* skip tracking slash commands for non-existent skills (merge request !70) ([8eb2778](https://git.woa.com/teamai/teamai-cli/commit/8eb2778))
  - 输入 `/data` 等不存在的 skill 不再被计入 `teamai stats` 统计
  - 新增 `skillExistsOnDisk()` 检查，验证 SKILL.md 存在后才记录
  - 仅影响 slash command 路径，Skill tool 调用不受影响

## [0.5.0](https://git.woa.com/teamai/teamai-cli/compare/v0.4.5...v0.5.0) (2026-03-25)

### 🚀 AI Coding Session Dashboard (Phase 1)

新增 `teamai dashboard` 命令，在浏览器中实时展示所有 AI coding session 的状态。解决多窗口 Alt+Tab 切换的痛点。

**新命令：**
- `teamai dashboard` — 启动本地 Web UI（默认 localhost:3721），展示 session 状态卡片
- `teamai dashboard -p <port>` — 自定义端口
- `teamai dashboard-report --stdin --tool <name>` — hook 内部使用，上报 session 事件

**Dashboard 功能：**
- 🟢🟡🔴⚪ 状态灯：running / waiting / error / idle
- Session 卡片展示：工作目录 (cwd)、首个 prompt 摘要、最后使用工具、活动时间
- SSE 实时推送，延迟 < 3 秒
- Session 识别：session_id 优先 + PID+cwd fallback
- 自动清理：Stop hook + 5 分钟 idle 超时 + 30 分钟移除
- JSONL 事件日志 + 超过 10,000 行自动 compact
- 暗色主题 Web UI，零新依赖（Node.js 内置 http 模块）

**Hook 变更：**
- 新增 4 个独立 dashboard hooks（SessionStart / PostToolUse / UserPromptSubmit / Stop）
- 与现有 usage tracking hooks 完全解耦，可独立开关

### Features

* add AI coding session dashboard (Phase 1) (merge request !69) ([25308dd](https://git.woa.com/teamai/teamai-cli/commit/25308dd08a32ed52a3a43aa661475c0e6893c0ea))


### Bug Fixes

* cleanup all teamai hooks (including outdated descriptions) before re-inject ([8352449](https://git.woa.com/teamai/teamai-cli/commit/8352449fed58398a008440cd80b9760602431bf7))
* usage tracking tool field + auto hook cleanup (merge request !68) ([3086278](https://git.woa.com/teamai/teamai-cli/commit/30862780f86e883de5bd74c710e94ab502b8cf16))
* usage tracking tool field correctly identifies each AI tool (merge request !67) ([dfd51ca](https://git.woa.com/teamai/teamai-cli/commit/dfd51ca197729b14eea5e9977f37114f02c04c42))

## [0.4.7] - 2026-03-24

### Fixed
- **彻底清理重复 hooks**：`cleanupLegacyHooks` 现在清理所有命令含 teamai 的条目（无论有无 description），修复了 description 关键词改名（如 "Check for updates" → "Auto-update"）导致的重复问题

### Tests
- 新增过时 description 清理测试，全量 340 测试通过

## [0.4.6] - 2026-03-24

### Fixed
- **Usage tracking `tool` 字段归因修复**：hook 命令从 `teamai track --stdin` 改为 `teamai track --stdin --tool <name>`，每个工具的 settings.json 注入各自标识（claude / claude-internal / codebuddy 等），usage 数据不再全部记为 `'claude'`
- **清理遗留重复 hooks**：早期版本注入的 hook 无 `description` 字段导致重复堆积，新增 `cleanupLegacyHooks()` 在注入前自动清理，非 teamai hook（如 continuous-learning）不受影响

### Added
- **Update 后自动刷新 hooks**：`teamai update` 成功安装新版后自动调用 `injectHooksToAllTools()`，老用户无需重新 `teamai init`，未初始化则静默跳过
- `track` / `track-slash` CLI 命令新增 `--tool <name>` option，缺省默认 `'claude'`（向后兼容）

### Tests
- 新增 17 个测试：--tool 参数传递、向后兼容、hook 命令字符串验证、遗留 hook 清理、非 teamai hook 保留、update 后 hooks 刷新
- 全量 317 测试通过，零回归

### For Existing Users
无需任何手动操作。下次 session 结束时 Stop hook 触发 `teamai update` → 自动安装新版 → 自动刷新 hooks + 清理重复条目。

## [0.4.5] - 2026-03-24

### Added
- **Slash Command 使用追踪**：新增 `UserPromptSubmit` hook 检测 `/slash-command` 调用（如 `/plan-eng-review`、`/tdd`），自动记录到 `usage.jsonl`
  - 新增 `teamai track-slash --stdin` CLI 命令，解析 Claude Code 的 `UserPromptSubmit` hook JSON
  - 支持冒号命名空间格式（如 `/gstack:tdd`）
  - `teamai init` 自动注入 `UserPromptSubmit` hook 到 Claude Code settings.json

### Fixed
- **Usage 上报竞态条件**：`reportUsageToTeam` 改为先 `git pull` 获取最新远端 stats 再合并本地数据，防止并发 push 时相互覆盖导致数据丢失

### Changed
- **Hooks 注入重构**：`hooks.ts` 从 200+ 行嵌套 if/else 重构为数据驱动的 `CLAUDE_HOOKS[]` 数组 + 通用 `ensureClaudeHook()` 函数，新增 hook 只需加一行定义
- `stats.ts` 和 `team-push.ts` 之间新增交叉引用注释，标注两处 merge 逻辑的关联

### Tests
- 新增 8 个 trackSlashCommand 测试：合法追踪、冒号命名空间、非 slash 忽略、空 prompt、空 STDIN、畸形 JSON、known-skills 更新
- 全量 302 测试通过，零回归

### For Existing Users
存量用户下次 `teamai pull` 或重新运行 `teamai init` 后，`UserPromptSubmit` hook 会自动注入，无需手动操作。

## [0.4.4] - 2026-03-22

### Added
- **Cursor Skill 使用追踪**：通过 postToolUse hook (matcher: `Read`) 检测 SKILL.md 文件读取，自动记录 Cursor 用户的 skill 使用到 `usage.jsonl`
  - `teamai init` 自动注入 postToolUse hook 到 Cursor 的 `hooks.json`
  - `UsageEvent.tool` 字段区分 `cursor` / `claude`，支持按工具来源分析使用数据
  - 适配 Cursor 原生 STDIN 格式（`file_path` 字段），经实际 hook 触发验证
- **Hook 自动更新**：stop hook 从 `teamai update --check` 改为 `teamai update`，支持根据 updatePolicy 自动安装更新（不再仅打印提示）
  - `doUpdate` 通过 TTY 检测区分 hook/手动模式，非 TTY 环境下 prompt 策略自动降级为提示

### Tests
- 新增 7 个测试：Cursor Read + SKILL.md 路径追踪、file_path 原生格式、非 SKILL.md 忽略、工具来源标记验证
- 全量 294 测试通过，零回归

### For Existing Users
存量 Cursor 用户需重新运行 `teamai init` 以注入 postToolUse hook。Claude Code 用户无需操作，hook 会在下次会话结束时自动更新。

## [0.4.3] - 2026-03-22

### Fixed
- **Stats 数据每次上报后丢失（Critical）**：`reportUsageToTeam` 每次 `teamai pull` 时直接覆写 `stats/<user>.yaml`，不与历史数据合并，导致之前累积的统计全部丢失。修复后先读取已有 stats 文件，count 累加、lastUsed 取更新值
- **`teamai stats` 在 pull 后显示空数据**：`showStats` 只读 `usage.jsonl`（每次成功上报后被 truncate 清空），导致用户看到 "No skill usage data yet"。修复后同时读取本地 `usage.jsonl`（未上报事件）+ 团队仓库 `stats/<user>.yaml`（已上报历史），合并展示完整统计
- **Skill 名提取字段兼容性不足**：`extractSkillName` 仅检查 `skill`/`name` 字段，遗漏部分 AI 工具的 hook 格式
  - 新增 `skill_name`、`command` 字段支持
  - 支持从 SKILL.md 文件路径（如 `/root/.cursor/skills/tdd/SKILL.md`）中自动提取 skill 目录名

### Tests
- 新增 17 个测试用例：mergeStats 合并逻辑（4）、extractSkillName 多格式提取（9）、边界条件（4）
- 全量 288 测试通过，零回归

## [0.4.2] - 2026-03-20

### Fixed
- **Skill 使用追踪完全失效**：PostToolUse hook 通过环境变量 (`$CLAUDE_TOOL_NAME`) 读取数据，但 Claude Code 实际通过 STDIN JSON 传递。hook 每次收到空参数，从未记录任何真实 skill 使用事件
  - 新增 `teamai track --stdin` 模式，从 STDIN 读取 Claude Code hook JSON 并解析 `tool_name`/`tool_input`
  - Hook 命令从 `'teamai track "$CLAUDE_TOOL_NAME" ...'` 改为 `'teamai track --stdin'`
  - 旧 CLI 参数方式仍兼容，支持手动测试
- **Skill 推荐始终显示 "you haven't tried it"**：`usage.jsonl` 上报到团队仓库后被 truncate 清空，但推荐引擎只读 `usage.jsonl`，丢失全部历史数据
  - 新增 `~/.teamai/known-skills.json` 持久化已用 skill 集合，不受 truncate 影响
  - 推荐引擎合并 `usage.jsonl`（未上报事件）+ `known-skills.json`（历史记录）两个数据源
- Hook 错误不再静默丢弃：stderr 从 `/dev/null` 改为追加到 `~/.teamai/debug.log`，方便排查

### For Existing Users
存量用户下次 `teamai pull` 时 hook 会自动升级为 `--stdin` 模式，无需手动操作。

## [0.4.1] - 2026-03-20

### Fixed
- `scanLocalForPush()` crash bug：遍历 `toolPaths` 时缺少 `toolPath.skills` null 检查，当工具配置没有 `skills` 字段时 `teamai push` 会崩溃 (TypeError)。该 bug 在 v0.3.13 重构时遗漏 (!61)
- `ToolPathsSchema.skills` 从 required 改为 optional，与运行时防御性检查一致

### Removed
- 清理 `syncTargets` 僵尸配置：v0.3.13 已改为自动检测工具，但 `syncTargets` 残留在 schema、init、28+ 处测试中。全部清除
- `init` 生成的 `teamai.yaml` 不再包含 `sharing.skills.syncTargets` 字段

## [0.4.0] - 2026-03-19

### Added
- **Skill Usage Tracking**: PostToolUse hook 自动追踪 Skill 工具调用，写入 `~/.teamai/usage.jsonl`
  - `teamai track <toolName> [toolInput]` — hook 调用的底层命令，自带 skill name 校验（防 path traversal）
  - `teamai stats` — 查看本地 skill 使用统计（次数 + 最近使用时间）
  - `teamai init` 自动注入 PostToolUse hook 到 Claude Code / Claude Internal / CodeBuddy 的 settings.json
- **团队 Usage 自动上报**: `teamai pull` 时自动聚合本地 usage 数据为 `stats/<user>.yaml` 并 git push 到团队仓库
  - Best-effort 策略，5s 超时，失败不阻塞 session 启动
  - 上报成功后自动截断本地 JSONL，文件永远很小
- **Skill Health Score**: 两维评分 = usage(0-60) + freshness(0-40)，0-100 分显示为 ★★★★★
- **Skill 推荐**: `teamai pull` 后自动推荐团队热门但用户未使用的 skill
- **Session 记录**: `teamai save-session [--summary "..."]` 收集会话工具使用记录并评估价值
  - 有价值（含错误/重试/踩坑）的 session 标记为可推送
  - 按月聚合存储到 `~/.teamai/sessions/<year-month>.md`
- **团队周报**: `teamai digest` 生成团队 AI 工具使用周报（最热 skill、活跃成员、session 摘要）
- 新增设计文档 `docs/designs/team-intelligence-platform.md`
- 新增 `TODOS.md` 记录延迟工作项

### New CLI Commands
| Command | Description |
|---------|-------------|
| `teamai track` | 追踪工具使用（PostToolUse hook 调用） |
| `teamai stats` | 查看本地 skill 使用统计 |
| `teamai save-session` | 保存会话工具使用摘要 |
| `teamai digest` | 生成团队周报 |

### For Existing Users
存量用户需重新运行 `teamai init` 以注入 PostToolUse hook。

## [0.3.14] - 2026-03-19

### Added
- 自动更新功能：新增 `teamai update [--check]` 命令，支持从 tnpm 检查并安装最新版本
  - 24 小时版本检查缓存，避免频繁请求 registry
  - 可配置更新策略：`auto`（自动安装）、`prompt`（提示确认）、`skip`（跳过）
  - PID 文件锁防止并发安装冲突
- Session 结束自动检查更新：`teamai init` 自动注入 Stop/SessionEnd hook，AI 工具会话结束时自动检测新版本

## [0.3.13] - 2026-03-17

### Added
- OpenClaw 支持：skills 和 rules 自动同步到 `~/.openclaw/skills/` 和 `~/.openclaw/rules/` (!57)

### Changed
- Skills sync 改为自动检测已安装工具，不再依赖 `syncTargets` 配置 (!58)
  - 遍历所有 `toolPaths` 并通过 `isToolInstalled` 检测 `~/` 下目录是否存在
  - 新增工具无需修改 `teamai.yaml` 即可自动同步
  - 与 rules sync 行为保持一致

### Fixed
- Cursor skills 路径修正：`.cursor/skills-cursor` → `.cursor/skills` (!56)

## [0.3.12] - 2026-03-12

### Fixed
- `teamai pull` docs 数量显示修复：之前始终显示 "Synced 1 docs"，现在正确显示实际文件数（如 "Synced 2 docs"）
- `teamai status` docs 计数修复：之前用 `listDirs` 统计目录数（结果为 0），改为用 `listFiles` 统计实际文档文件数

## [0.3.11] - 2026-03-12

### Fixed
- 文件系统操作（目录扫描、内容比较、复制、mtime 计算）全局过滤 `__pycache__/`、`.pyc`、`.DS_Store`、`node_modules` 等无关文件，避免 push/pull 时产生误判的"已修改"diff

## [0.3.10] - 2026-03-11

### Added
- Rules 子目录支持：`teamai push`/`pull` 递归扫描 rules 目录，支持按语言/类别组织规则文件（如 `common/`、`python/`、`golang/`）(!52)
- 新增 `listFilesRecursive()` 工具函数用于递归文件遍历
- `teamai push` 默认显示每个资源的源文件路径

### Changed
- CLAUDE.md 引用从逐文件列举改为目录级引用（`~/.claude/rules/`），减少上下文占用
- CLAUDE.md 新增 docs 目录引用（`~/.teamai/docs/`）
- `teamai pull` 日志从 "Merged N rule(s) into CLAUDE.md" 改为 "Synced N rule(s)"

## [0.3.9] - 2026-03-10

### Fixed
- `teamai init --repo group/subgroup/repo` 多级路径支持：`gf repo clone` 不支持三级及以上路径，改为回退到带 OAuth token 的 `git clone`
- `gfCreateRepo` 查找 namespace 时使用 `full_path` 匹配，修复多级 group 下创建仓库 namespace 匹配失败的问题

## [0.3.8] - 2026-03-10

### Added
- `teamai push` skill 推送时自动维护 CONTRIBUTORS 文件，记录每个 skill 的贡献者 (!46)

### Fixed
- `gfGetOAuthToken` 返回用户密码而非 OAuth token (!47)
- OAuth token 改为从 `~/.netrc` 读取，替代不可靠的 `git credential fill` (!48)
- 修正 OAuth token 相关的误导性注释 (!49)
- `gf mr create` MR title/description 使用 shell 单引号，修复换行符丢失问题 (!50)
- 支持多级 group 路径的仓库 URL 解析（如 `group/subgroup/repo`）(!42)

### Changed
- 简化 README，按角色（管理员/成员）分离快速上手指南 (!43, !45)

## [0.3.7] - 2026-03-09

### Fixed
- `gf mr create` 创建 MR 时 PushNotFastForward 错误：`pushRepoBranch` 在 push 后切回 master，导致 gf 内部 push HEAD 时分支不匹配。现在保持 HEAD 在 source branch 直到 MR 创建完成

## [0.3.6] - 2026-03-09

### Fixed
- `teamai remove` 创建 MR 失败（"remote not found"）：`gfMrCreate` 调用缺少 `cwd` 参数，导致 gf CLI 在错误目录下执行

## [0.3.5] - 2026-03-09

### Fixed
- `teamai members` 读取前先 `git pull`，确保能看到远程新注册的成员
- `teamai init` 已配置 reviewer 的团队仓库，新成员加入时不再重复提示配置 reviewer

## [0.3.3] - 2026-03-09

### Fixed
- `teamai init` 新成员注册 push 失败：当团队仓库中缺少某些 `.gitkeep` 文件时，`git add` 报错导致整个 push 失败，成员注册信息无法推送到远程 (!36)

## [0.3.2] - 2026-03-09

### Added
- `teamai push`/`teamai status` 检测本地已修改的 rules，在差异扫描中标记 modified 状态 (!31)
- 新增 `src/utils/fs.ts` 文件内容比对工具函数，支持跨工具目录的内容一致性检查
- 新增 `fs-compare.test.ts`、`rules.test.ts`、`skills.test.ts`、`skip-uninstalled-tools.test.ts` 测试文件

### Fixed
- `teamai pull` 跳过未安装的 AI 工具，不再向不存在的工具目录同步资源 (!34)
- `teamai push` 扫描改为跨所有工具目录比对内容，修复时间戳比较的 timing bug (!33)
- `teamai doctor` 不再误报 Cursor hook 缺失 (!32)

### Changed
- 项目名称由 "Team AI DevKit" 更名为 "团队 AI 经验共享框架 TeamAI" (!35)

## [0.3.1] - 2026-03-08

### Added
- `teamai pull` env 变量注入改为 source 文件引用方式，避免直接修改 shell profile (!30)
- env push 改为 deferred 模式，减少不必要的 MR 创建

## [0.3.0] - 2026-03-08

### Changed
- **重构资源类型**：移除 hooks 和 instincts 资源类型，简化架构 (!26)

### Fixed
- `teamai init` 处理不存在和空仓库的场景 (!27)
- `teamai init` clone path 修复及误判仓库不存在的问题 (!28)

### Removed
- 删除 `teamai sync` 命令（不安全的双向同步） (!29)
- 删除 `src/resources/hooks-config.ts` 和 `src/resources/instincts.ts`

## [0.2.4] - 2026-03-08

### Removed
- 删除 `teamai sync` 命令：该命令在 pull 阶段会无提示覆盖本地修改，存在数据丢失风险。请分别使用 `teamai push` 和 `teamai pull`

## [0.2.3] - 2026-03-08

### Fixed
- `teamai init` clone path 不再交互确认，直接使用默认路径 `~/.teamai/team-repo`
- 修复仓库存在却误判为"不存在"的问题：git 对象统计中的 `reused 404` 被误匹配为 HTTP 404

## [0.2.2] - 2026-03-07

### Fixed
- `teamai init` 不存在的远程仓库自动创建：检测到仓库不存在时询问用户确认，通过 TGit API 自动创建
- `teamai init` 空仓库克隆兜底：克隆空仓库后目录不存在时，自动 `git init` + 配置 remote
- `pushRepoDirectly` 首次 push 设置 upstream (`git push -u origin <branch>`)，兼容 main/master 等分支名

### Added
- `gfGetOAuthToken()` 从 git credential store 提取 OAuth token
- `gfCreateRepo()` 通过 TGit REST API (Bearer auth) 创建远程仓库
- `RepoNotFoundError` 错误类型，区分"仓库不存在"和其他克隆错误
- `initRepo()` 本地 git 初始化 + 添加 remote 的工具函数
- `init.test.ts` 覆盖空仓库兜底、自动创建、用户拒绝、创建失败等场景

## [0.2.1] - 2026-03-07

### Fixed
- 修复 gf CLI 下载地址错误：改为从 `mirrors.tencent.com` 官方源下载
- 修复平台架构名称：x64/arm64（之前误用 amd64）

## [0.2.0] - 2026-03-07

### Changed
- **认证方式改造**：使用工蜂 CLI (`gf`) 替代手动 Private Token 配置
  - `teamai init` 自动安装 gf CLI 到 `~/.teamai/gf/`（无需 sudo）
  - 通过 `gf auth login` 交互式 OAuth 登录（支持 iOA、浏览器设备码、手动 Token）
  - 不再需要手动获取和配置 `TGIT_TOKEN`
- **Clone 方式改造**：使用 `gf repo clone` 替代 simple-git clone
  - gf clone 自动将 OAuth token 嵌入 remote URL，后续 git pull/push 无需额外认证
- **MR 创建改造**：使用 `gf mr create` 替代 TGit v3 REST API
  - reviewer 直接传 username，不再需要查询 user ID
  - 影响 `teamai push`、`teamai remove`、`teamai env add/remove`

### Removed
- 删除 `src/utils/tgit-api.ts`（TGit v3 REST API 客户端）及其测试文件
- 不再需要 `TGIT_TOKEN` 环境变量
- 移除手动 token 配置流程（`askSecret`、`openBrowser`、`saveTokenToEnvFile`）
- 移除 `resolveRepo` 预检查（`getProject`、`isRepoEmpty`、`fileExistsInRepo`）

### Added
- 新增 `src/utils/gf-cli.ts`：gf CLI 安装、认证、clone、MR 创建的完整封装
- `teamai doctor` 新增 gf CLI 安装和认证状态检查

## [0.1.14] - 2026-03-06

### Added
- 团队环境变量同步：新增 `env` 资源类型，支持从团队仓库 `env/env.yaml` 同步环境变量到成员的 shell 配置文件 (!23)
- `teamai env list` — 列出团队环境变量
- `teamai env add <key> <value>` — 添加/更新环境变量（通过 branch + MR 流程）
- `teamai env remove <key>` — 删除环境变量（通过 branch + MR 流程）
- `teamai pull` 自动将 env 变量注入 ~/.bashrc 或 ~/.zshrc，使用标记注释 `[teamai:env:start/end]` 实现幂等更新
- `teamai pull` 同时写入 `~/.teamai/env` 作为 KEY=VALUE 格式备份
- `teamai status` 显示 env 变量计数，`teamai list env` 显示变量详情
- `teamai doctor` 新增 shell profile env 注入检查项
- `teamai init` 创建 `env/` 目录，默认配置含 `env: { injectShellProfile: true }`
- 支持 `sharing.env.shellProfilePath` 自定义注入路径，`sharing.env.injectShellProfile: false` 禁用注入

## [0.1.13] - 2026-03-06

### Added
- `teamai pull` 输出详情：显示 skills/instincts 的新增/更新数量（如 `3 new, 29 updated`），hooks 显示实际条目数 (!20)
- TGit API `fileExistsInRepo` 辅助函数：检查远程仓库文件是否存在 (!18)

### Fixed
- `teamai --version` 从 `package.json` 动态读取版本号，不再硬编码（修复 0.1.12 版本号不一致问题）
- 修复 MR 创建时 `web_url` 返回 undefined 及 reviewer 未设置的问题（TGit v3 API 兼容） (!17)
- `teamai init` 对已有 teamai 仓库/已注册成员跳过多余确认提示 (!18, !19)
- `teamai init` 使用 `default_branch` 替代硬编码 `master` 检查远程文件 (!19)
- Session start hook 去掉 `--silent`，新会话启动时可见 pull 输出；`teamai init` 自动更新旧版 hook command (!20)
- `teamai pull` docs 目录只有 `.gitkeep` 时跳过同步，复制时过滤 dot 文件 (!20)

## [0.1.11] - 2026-03-05

### Added
- CodeBuddy IDE 支持：hooks/skills/rules 同步覆盖 CodeBuddy 工具目录 (!15)
- 分支 + MR 工作流：`teamai push` 改为创建独立分支并自动创建 Merge Request，支持 reviewer 审批 (!14)
- Tombstone 机制：已删除的资源不会被 `teamai push` 重新推送 (!12)

### Changed
- 简化成员管理：移除 readonly/write 角色系统，所有成员统一权限 (!13)

## [0.1.9] - 2026-03-05

### Added
- `teamai remove <type> <name>` 命令：从团队仓库和本地删除 skills/rules 资源 (!10)
- Cursor hooks 支持：`teamai init` 自动注入 `.cursor/hooks.json` 格式的 SessionStart hook (!9)

### Fixed
- 文档与代码对齐 (!11)

## [0.1.7] - 2026-03-05

### Added
- `teamai push` 支持推送 rules 到团队仓库 (!6)
- 成员角色管理：支持 readonly/write 角色区分 (!5)
- `teamai init --repo` 支持短格式 `owner/repo` (!1)

### Changed
- Rules 分发改为独立文件同步到各工具 rules 目录，不再内联到 CLAUDE.md (!7)

### Fixed
- `teamai init` 自动配置 git user (!4)
- TGIT_TOKEN 获取链接更新为 `/profile/account` (!2)

## [0.1.0] - 2026-03-03

### Added
- 初始发布
- `teamai init` — 初始化团队仓库关联、注册成员、注入 SessionStart hooks
- `teamai push` — 推送本地 skills 到团队仓库
- `teamai pull` — 拉取团队资源（skills、rules、hooks、docs）到本地 AI 工具目录
- `teamai sync` — 双向同步（push + pull）
- `teamai status` — 查看本地与团队仓库的差异
- `teamai list` — 列出团队资源
- `teamai members` — 列出团队成员
- `teamai doctor` — 诊断配置问题
- 支持 Claude Code、Codex、Claude Code Internal、Cursor 四种 AI 工具
- SessionStart hook 自动拉取团队最新内容
