# Uninstall & FAQ

> Part of the [TeamAI CLI Usage Guide](../usage-guide.md).

---

## Uninstall

`teamai uninstall` removes the agent resources TeamAI installed. Files you created stay, unless taking teamai's part out of one leaves it empty. A user-scope uninstall removes `~/.teamai` but your own `drivers/`, `runtimes/`, `sandboxes/` and `tools/` in it, and its preview and output name what it keeps. The last one also removes the warm images and sbx templates teamai's sandbox recorded making, and names any it leaves. It also keeps data for projects still registered on this machine. Uninstall each project first. Then run `teamai uninstall` outside any project to remove the remaining shared data.

In a project, uninstall also removes the worktrees that failed or cancelled workflow runs kept, when nothing in one is left out of its branch: no uncommitted change, and no file git ignores. The branches stay, with the runs' commits. Once no run worktree is left, it removes what teamai set up for them: its block in `.git/info/exclude`, the `extensions.worktreeConfig` it turned on, and an empty `.teamai/`. Any other worktree stays, such as one with uncommitted changes, an ignored `.env`, or a HEAD on no branch. The preview and the output name it with the `git worktree remove --force` command that removes it, and that setup stays with it.

An uninstall that removes the shared data refuses while a workflow run still holds a place on a step runtime, such as a sandbox, a T3 thread or a Paseo agent: removing teamai's records would leave nothing to close it. Let the run end, or stop it with `teamai workflow cancel <run>`, then uninstall again. It also refuses while teamai drives a workflow run on this machine:

```text
✖ Cannot uninstall while teamai drives run r844ee61183cc4915 on this machine (process 83460): it would write the run again into what the uninstall removes. Stop that driver (Ctrl-C), then run `teamai uninstall` again.
```

`--dry-run` still previews, and warns of each run that would make it refuse.

A workspace uninstall can keep built-in hooks in your tool home because other installs may use them. If the uninstall preview lists hooks under "Kept for other teamai installs" and you have confirmed that no other workspace, checkout, user-scope install, or HTTP agent needs them, run `teamai hooks remove` in the still-configured workspace before uninstalling it. A later uninstall outside the workspace may only remove `~/.teamai`.

In a project using a shared data partition, full uninstall removes shared hooks and registrations from every checkout before removing the partition. `uninstall --agent <tool>` removes that tool's hooks and registration only from the current checkout, unless that tool is the last one using the partition; in that case the partition and every checkout's hooks are removed. Bare-repository worktrees own their hook files independently.

If Codex cannot withdraw a project trust grant that TeamAI recorded, the warning names the project table and its `config.toml` file. When `teamai uninstall --agent codex` keeps the workspace, it keeps the failed grant record too. Fix the reported problem and repeat the command. A full workspace uninstall has already removed the record, so repeating it cannot retry that grant. If you no longer trust the project, check the named table and remove only its `trust_level` setting. Leave other projects and any settings you added intact.

A targeted project exclusion also requires confirmation or `--force`, even when there are no local files to remove. `--dry-run` and a declined confirmation leave the project config unchanged.

```bash
# Preview every managed path that will be removed (no actual changes)
teamai uninstall --dry-run

# Interactive confirmation
teamai uninstall

# Skip confirmation and uninstall directly (for scripts/CI)
teamai uninstall --force

# Uninstall only one tool's resources (mirrors `init --agent`)
teamai uninstall --agent claude
```

To rejoin after uninstalling:

```bash
teamai init --repo https://github.com/your-org/your-repo --scope user --role <role_id> --force
```

---

## FAQ

**Q: `init` warns that member registration failed or the reports branch is busy?**

Local setup still completes. A failed registration names the cause; fix it and
re-run the same `teamai init` command to retry. If another write holds the
`teamai-reports` branch, wait for it to finish, then re-run that command.

**Q: A command says `Cannot acquire lock <path>: <reason>`?**

The lock could not be inspected, created or reclaimed, including during a
dry-run preview. Fix the filesystem error it names
(for example permissions, a full disk, or a parent path that is a file), then
retry. Waiting for another teamai process will not fix these errors. A lock held
by another process still uses the command's usual busy/skip message; an existing
lock that cannot be read due to permissions or names no owner is also treated as
held to protect it.

**Q: Lock files stay behind in `~/.teamai` after a crash?**

A lock file records the PID of the process that took it. One whose owner is
gone cannot block anything: the next command that takes the same lock reclaims
it automatically, and a process that exits normally now removes the locks it
still holds. `teamai doctor` reports any leftovers, and
`teamai doctor --fix` removes the ones whose owner is provably dead — a lock
held by a live process, or one that names no owner, is never removed.

**Q: Can user scope and workspace scope coexist?**

Yes, but workspace scope remains isolated by default. When the current working directory contains a workspace-scope config, it is active and user scope is skipped. Initialize user scope first, then initialize the workspace with `--inherit-user-scope` (or set `inheritUserScope: true` in the workspace's local config) to compose safe resources and Recall results. MCP and secrets remain workspace-only. A workspace with `inheritUserScope: true` also receives user-scope env variables unless the workspace declares the same key as a variable or a secret. Hooks are the exception: a non-self workspace scope injects the built-in hooks into HOME so `hook-dispatch` can gate on `cwd` (see the Hooks section).

**Q: `pull` says a workspace child is left out?**

A repo set up inside a workspace counts only when it uses the workspace's team repo and is not in self mode. The line names the repo and the reason. Run `teamai init <team repo>` in that repo to include it, or leave it as is: it keeps working on its own. `teamai doctor` lists every child left out.

**Q: `pull` in a workspace says a skill, agent or server "differs between" two namespaces?**

Two repos inside the workspace receive an item of that name with different content, so the workspace holds it and names it: what teamai installed for it before stays, in the place the workspace's rules give it. Make the two copies equal in the team repo, or rename one. Each repo still receives its own copy.

**Q: `teamai init` says it's already initialized?**

In interactive mode, you'll be asked whether to overwrite — type `y` to confirm. You can also use `--force` to skip the confirmation:

```bash
teamai init --repo https://github.com/your-org/your-repo --force
```

**Q: How do I move a workspace to another team, and what happens to the old team's files?**

Run `init` with the new team repo and `--force`, then `pull`:

```bash
teamai init https://github.com/your-org/platform-team --agent claude,codex --force
teamai pull
```

The pull removes the old team's skills and rules that teamai delivered and you did not change, from every tool. A copy you edited stays, and the pull names it:

```text
✔ [workspace] Synced 1 skills (1 new, 0 updated)
    new: terraform-plan
⚠ [workspace] Kept /work/app/.claude/skills/storybook: teamai no longer delivers storybook here, but you changed this copy. Delete it when you no longer need it.
ℹ [workspace] Removed 2 skill(s) no longer delivered here: react-review, storybook.
```

| Before (frontend team) | After (platform team) |
| --- | --- |
| `.claude/skills/react-review` | removed |
| `.claude/skills/storybook` (you edited it) | kept |
| `.codex/skills/storybook` | removed |
| `.claude/rules/frontend-style.md` | removed |
| — | `.claude/skills/terraform-plan`, `.codex/skills/terraform-plan`, `.claude/rules/platform-style.md` |

Hermes and OpenClaw are the exception. Your user scope and every project share their one skills directory (`~/.hermes/skills`), so the old team's skills stay there. Delete one yourself once no other install delivers it.

**Q: Why are my team's Codex skills in `.agents/skills` instead of `.codex/skills`?**

Codex reads both directories. teamai puts all of one team's skills in the same one, so a skill that links to another (`../lint/SKILL.md`) finds it. While `.agents/skills` holds teamai's copy of any team skill, for example one an older release wrote there, every team skill goes there:

```text
before pull                          after pull
~/.agents/skills/lint     (teamai)   ~/.agents/skills/lint
~/.codex/skills/review    (teamai)   ~/.agents/skills/review   <- moved, ../lint/SKILL.md resolves
~/.agents/skills/my-notes (yours)    ~/.agents/skills/my-notes <- never touched
```

A skill of yours with a team skill's name is left alone: the team copy goes to `.codex/skills`, and every full pull prints `Codex skill conflict for <name>`. A copy of teamai's you edited in the other directory stays where it is, with a conflict line too. Without a teamai copy in `.agents/skills`, everything goes to `.codex/skills`.

**Q: After `teamai init` in a project, there is no `.claude/` (or `.cursor/`, `.codebuddy/`) directory?**

For a built-in tool, `init` without `--agent` and a non-interactive terminal does not create a tool root because you have not selected an agent. `teamai init` does not copy team skills, rules or MCP. Run `teamai init <repo> --agent claude` (or another agent ID) to create that tool's root and install its hooks. The team's resources arrive when that tool starts a session, or when you run `teamai pull`. You can also open the tool in the project. Its SessionStart hook creates the root and pulls resources.

`teamai pull` does not create missing agent roots. The exception is the first pull in an inherited submodule clone, which seeds roots from the original submodule's configuration ([project checkouts](./distribution.md#project-checkouts)). For a custom agent defined only in `teamai.yaml`'s `toolPaths`, `init --agent <id>` creates its root during git-backed init. HTTP init cannot read local `teamai.yaml` paths, so it creates roots only for installed built-in agents.

**Q: A `toolPaths` entry in `teamai.yaml` — what happens to the keys it does not name?**

The entry replaces that tool's default whole: keys you omit are *gone*, not inherited. An entry that customizes `skills` but omits `settings` leaves the tool with no settings file, so hook reconciliation silently skips it; omitting `skills` or `rules` disables that delivery on purpose. `teamai doctor` names every key a custom entry dropped that the default table provides, with the value to add back. A team [tool instance](./reference.md#team-tools-tools) named like the tool (`tools/claude.yaml` with `paths`) replaces the entry the same way, and `doctor` names the file.

**Q: Hooks aren't firing automatically?**

```bash
teamai doctor        # Diagnose
teamai hooks inject --dry-run # Preview first
teamai hooks inject  # Re-inject
```

**Q: `push` says "no new resources detected"?**

`push` only detects new or modified resources. If nothing changed, there's nothing to push.

**Q: How do I delete resources that were already pushed?**

```bash
teamai remove skills <name>
teamai remove rules <name>
```

---

> **Repo**: https://github.com/Tencent/teamai-cli
> **Feedback**: file an Issue in the repo
