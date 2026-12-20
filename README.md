# CLIProxyAPI 与本机 MCP 协作

macOS、原生 Windows 和 Linux/WSL 都可以作为独立执行节点，各自运行一个只用 Python 标准库的 MCP stdio 进程。Codex、Claude、文件和计算均在发起调用的节点本地运行。所有节点可共用一个 CLIProxyAPI 网关；网关所在的 Mac 也可以同时作为执行节点。运行时无需 SSH 调度，也无需额外监听端口。

| 工具 | 实际运行方式 | 文件参数 |
|---|---|---|
| `ask_codex` | 本地 `codex exec`，使用 `cliproxy-ai-bridge` 配置和网关的 Responses 接口 | 本机 CLI 读取路径。默认只读；用户要求时可传 `allow_write: true`，使用 Codex 工作区写入模式。 |
| `ask_claude` | 本地 `claude -p`，使用网关的 Anthropic 接口 | 本机 CLI 读取路径。默认只有读取工具；`allow_write: true` 增加编辑工具。 |
| `ask_deepseek` | 向网关发送 `POST /v1/chat/completions` | 只发送明确列出的 UTF-8 文件。单文件最多 64 KiB，合计 128 KiB；大文件请在本机先生成摘要。 |

三个工具都接收 `prompt`、本机绝对目录 `workdir` 和可选的 `files`（位于 `workdir` 下的文件绝对路径）。调用前递增 `AI_CALL_DEPTH`。客户端启动时通常为 0，可进入第 1 和第 2 层；第 2 层内再次调用时会被拒绝。DeepSeek 是单次 API 工具，本身不运行 MCP 客户端。

默认模型：Codex `gpt-5.6-sol`、Claude `claude-haiku-4-5-20251001`、DeepSeek `ds/deepseek-flash`。如果网关使用其他模型 ID，可以在安装时传入 `--codex-model`、`--claude-model`、`--deepseek-model`。

## 在已配置的节点使用

macOS 或 Linux/WSL：

```bash
source ~/.config/cliproxy-ai-bridge/env.sh
cd /绝对路径/到/项目
codex --profile cliproxy-ai-bridge
# 或：
claude --model claude-haiku-4-5-20251001
```

可以直接对话说：“请调用 `ai_bridge` 的 `ask_claude` 复核 /项目绝对路径/app.py，工作目录是 /项目绝对路径，使用只读模式。”也可以从 Claude Code 用同样的方式调用 `ask_codex`。

从 Codex 或 VS Code 对话里点名 DeepSeek 时，使用 `mcp__ai_bridge__ask_deepseek`。Codex 内置的子代理和这个 MCP 工具是两条独立路径。目录整理可以先在本机生成简短清单，交给 DeepSeek 分类；DeepSeek 不直接操作文件。

如果旧会话没有加载 MCP 工具，可以在执行节点的终端用 `python3 ~/.mcp-ask-deepseek.py --workdir /项目绝对路径 --prompt "任务" --file /项目绝对路径/清单.txt` 调用同一个 DeepSeek 工具。没有要传的文件时省略 `--file`；Windows 用本机安装的 Python 和 Windows 绝对路径。

原生 Windows：在 PowerShell 中加载本机环境，再进入原生 Windows 路径：

```powershell
# 如果当前 PowerShell 禁止加载本地脚本，先打开一个会话：
# powershell.exe -NoProfile -ExecutionPolicy RemoteSigned
. "$HOME/.config/cliproxy-ai-bridge/env.ps1"
Set-Location 'C:\path\to\project'
codex --profile cliproxy-ai-bridge
# 或：
claude --model claude-haiku-4-5-20251001
```

使用编辑器或桌面对话框时，先确认当前会话运行在哪台节点，以及它是否已加载该节点配置里的 `ai_bridge`。安装后已有会话可能需要重新连接或新建。传文件参数时使用执行节点本机能读到的绝对路径。

## 在执行节点安装

1. 在节点上安装 Python 3.11+、Codex CLI（需支持配置层 `--profile NAME`）和 [Claude Code](https://code.claude.com/docs/en/setup)。Windows 使用原生 `codex.exe` 和 `claude.exe`；如果它们不在 PATH，可向安装脚本传入 `--codex-executable` 或 `--claude-executable`。
2. 在节点上克隆本仓库，或将本目录下的 `.mcp-ai-bridge.py`、`ask-deepseek.py`、`install-node.py`、`verify-node.py` 和 `verify-live.py` 一起复制到节点上的同一个目录。
3. 把下例中的 `http://proxy-host:8317` 换成实际网关地址（不带 `/v1`）。如果节点就是运行网关的 Mac，可以使用 `http://127.0.0.1:8317`；其他节点使用可达的网关地址。安装程序将密钥保存在本机独立文件中，POSIX 系统用 `0600` 权限，Windows 用仅当前用户可访问的目录 ACL。

```bash
read -rsp 'CLIProxyAPI key: ' AI_BRIDGE_INSTALL_KEY
printf '\n'
printf '%s\n' "$AI_BRIDGE_INSTALL_KEY" | python3 install-node.py --gateway http://proxy-host:8317
unset AI_BRIDGE_INSTALL_KEY
source ~/.config/cliproxy-ai-bridge/env.sh
python3 install-node.py --register-claude
```

在 Windows PowerShell 中可这样输入密钥，避免将其填到命令行参数里：

```powershell
$key = Read-Host 'CLIProxyAPI key' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($key)
try {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) |
        python install-node.py --gateway http://proxy-host:8317
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
. "$HOME/.config/cliproxy-ai-bridge/env.ps1"
python install-node.py --register-claude
```

安装程序维护 `~/.codex/config.toml`、`~/.codex/AGENTS.md`、`~/.claude/CLAUDE.md` 中各自带标记的配置，并由 `claude mcp add --scope user` 注册 Claude。在 macOS 和 Linux 上也会为 zsh 或 Bash 加载环境文件；Windows 用生成的 `env.ps1`。Codex 的专用配置层保留原来的默认模型，并且只对 `ai_bridge` 启用非交互调用。被修改的原文件按时间备份在 `~/.config/cliproxy-ai-bridge/backups/` 中。

环境变量写入 `~/.config/cliproxy-ai-bridge/env.sh`：

```bash
CLIPROXY_HOST="http://proxy-host:8317"
OPENAI_BASE_URL="http://proxy-host:8317/v1"
ANTHROPIC_BASE_URL="http://proxy-host:8317"
NO_PROXY="localhost,127.0.0.1,proxy-host,100.64.0.0/10"
```

同时设置小写 `no_proxy`。DeepSeek 的 Python 请求明确直连网关，不经过系统代理。对只接受普通主机名而不支持 CIDR 的客户端，网关 IP 也已单独列出。

## 验证

```bash
source ~/.config/cliproxy-ai-bridge/env.sh
codex mcp get ai_bridge
claude mcp list
python3 verify-node.py ask_codex ask_deepseek ask_claude
python3 verify-live.py --check-client-depth
```

`verify-node.py` 检查 stdio 握手、工具列表、深度上限以及三个工具读取临时文本的真实模型请求。`verify-live.py` 检查两个真实 CLI 是否通过自己的 MCP 配置发出调用，验证双向调用和 `AI_CALL_DEPTH` 环境继承。验证只使用临时标记文件，但真实模型调用会消耗少量 API 用量。
