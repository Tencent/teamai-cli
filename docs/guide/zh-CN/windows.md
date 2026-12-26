# Windows：让钩子生效

> 本文是 [TeamAI CLI 使用指南](../../usage-guide.zh-CN.md) 的一部分。

> TeamAI 的 Agent 钩子在 Windows 上不触发时该查什么。

## 摘要

钩子写的是 Git Bash 的绝对路径，不会走到 WSL。WorkBuddy 用自带的 shell，ZCode 用 Node。找不到 shell 的工具会被跳过。`teamai doctor` 检查钩子配置，但不能证明 Agent 实际触发了钩子。

## 验证

```powershell
teamai doctor                       # 每个已安装工具的钩子都应报告健康
teamai hooks list                   # 各工具的内置钩子集合

# 在测试工作区直接调用派发器，保留标准错误输出
& "C:\Program Files\Git\bin\bash.exe" -lc "teamai hook-dispatch session-start --tool claude"; $LASTEXITCODE
```

退出码为 0 只表示手动命令成功返回，不能确认 Agent 实际触发了钩子，也不能确认后台处理已完成。要验证实际触发，请在测试工作区启动一个新的 Claude Code 会话，观察预期的钩子效果。请使用测试工作区，因为会话启动处理可能触发拉取或上报。

每个事件做什么，见[基础 Harness](sharing.md#hooks)。

## Hook 目录

[hook 目录](sharing.md#hooks)的路径用正斜杠写出，teamai 不加引号。`C:\Users\Zoë Li` 这样的 home 带空格，所以要给变量加引号：

```text
command: bash "${TEAMAI_HOOK_DIR}/scan.sh"       # bash "C:/Users/Zoë Li/.teamai/hooks/block-secrets.e246f037/scan.sh"
command: node "${TEAMAI_HOOK_DIR}/check.mjs"
command: powershell -File "${TEAMAI_HOOK_DIR}/scan.ps1"
```

Git Bash、Windows PowerShell 和 Node 都能读正斜杠路径。命令在各工具所用的 shell 里运行，见上文。

## 拉取时的长路径

TeamAI 在 Windows 上为它启动的每个 Git 进程启用 `core.longpaths`——共享客户端与每次克隆——
不会修改全局或仓库的 Git 配置。团队仓库刷新先检出文件，再按角色过滤，因此未启用的命名空间中
层级很深的 skill 资源也需要长路径支持；首次 `teamai init` 克隆同样需要它，才能检出团队仓库里
已有的长路径。

其他 Git 命令和工具可能仍需要单独配置长路径支持。

如果 Git 配置显式设置了 `core.longpaths=false`，部分 Git 版本仍需要将该设置改为 `true`。

## 钩子仍不触发

- **没装 Git for Windows。** 没有它时派发命令退化为裸 `bash`，Windows 会解析到 WSL 启动器；
  安装 Git for Windows 后运行 `teamai hooks inject`。
- **`teamai doctor` 说 `gh` 未登录**，而 `gh auth status` 显示已登录。`doctor` 启动 `gh` 时可能
  没带 `APPDATA`，所以看不到登录态。其他检查都通过时可以忽略。
