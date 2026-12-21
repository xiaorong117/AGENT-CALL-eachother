# CPA Agent 节点管理

CLIProxyAPI 原生插件。登录 CPA 管理台后，从侧栏打开 **Agent 节点管理**。状态面板同时显示节点可达性、Codex CLI 版本、桌面后台版本、Claude Code、网关连通性和 Codex 的 `ai_bridge` 注册状态。

主页可以针对单个节点安装 OpenAI 最新稳定版 Codex CLI，也可以一键升级所有可升级的在线节点。Windows 和 WSL 用官方独立安装器；Mac 用现有的 Homebrew Cask。灰色升级键会显示具体原因。**CLI 和桌面后台是两个独立组件**：插件只升级 CLI，不会替换、停止或重启正在工作的桌面后台；后台仍是旧版时页面会单独提示。

**模型配置**页签读取各节点本机的 Codex 模型目录、默认模型、网关地址，以及本机检测到的 CLIProxyAPI 配置中显式声明的模型别名。页面还显示 Mac 网关 `/v1/models` 的实时模型列表并支持搜索。两种操作都先生成带过期时间的预览，由用户确认后才应用：

- **同步模型目录**：以 Mac 本机 Codex 的模型目录文件为来源，原子替换所选远端节点的目录文件；不改变默认模型。若目标节点当前默认模型不在新目录中，该节点会被阻止。
- **设置默认模型**：只修改所选节点 Codex 配置的顶层 `model`，要求该模型已在节点本地目录中，并且出现在 Mac 网关实时列表中。

写入前会再次核对网关、节点状态和文件 SHA-256；有变化就拒绝应用。被修改的文件会在节点 `~/.codex/model-fleet-backups/` 留下原文件备份。模型同步只改节点本地 Codex 配置，不修改 CPA 上游配置、密钥，也不会重启后台。新目录通常需要在该节点新开 Codex 会话后生效。

显示“已注册”表示 Codex 找得到 MCP 配置，网关返回 401 表示网络可达，这两项检查都不产生模型调用，也不等同于真实模型调用成功。

## 构建和安装

在启用了插件加载的 Apple Silicon Mac 上，需要 Go、Xcode Command Line Tools 和支持 C 插件 ABI 的 CLIProxyAPI（已用 8.1.21 测试）。

```bash
cd cpa-agent-fleet
CGO_ENABLED=1 go build -buildmode=c-shared -o /tmp/cpa-agent-fleet-v0.2.0.dylib .
install -d -m 700 ~/.config/cpa-agent-fleet
install -m 600 nodes.example.json ~/.config/cpa-agent-fleet/nodes.json
# 编辑 nodes.json，填入网关的 Tailscale 地址和已配置的 SSH 别名
install -m 755 /tmp/cpa-agent-fleet-v0.2.0.dylib ~/.cli-proxy-api/plugins/darwin/arm64/
```

使用 CPA 的实际插件目录。如果禁用了单个插件，从管理台的 Plugins 页面启用。支持热加载的版本可在安装后刷新侧栏。升级前保留旧版 dylib 即可回滚。

侧栏页面需要在当前页输入 CPA 管理密钥。默认只在页面内存中保留它；也可以主动勾选“在此浏览器记住管理密钥”：此时浏览器用本机生成的不可导出 AES-GCM 密钥加密后存入当前站点来源隔离的 IndexedDB。明文不会写入 `localStorage`、`sessionStorage`、DOM 文本、URL 或日志。下次打开页面会静默读取并连接；点击“忘记已保存密钥”会删除密文并清空页面内存。若浏览器或当前来源不支持 WebCrypto/IndexedDB，记住选项会禁用，仍可手动输入。公开资源只提供静态 HTML、CSS 和 JavaScript，节点数据、模型预览及应用都走 CPA 已认证的 Management API。

## 增加节点

在 Mac 上编辑 `~/.config/cpa-agent-fleet/nodes.json`。`platform` 支持 `mac`、`windows` 和 `wsl`。远端以 Mac 上已经配置并确认主机密钥的 SSH 别名为准；可选 `jump` 用于现有跳板。管理页不接收临时 SSH 地址或命令。Mac 本机探测会直连网关端口的环回地址。

协作仍在执行节点本机进行：[安装和使用本机 MCP](../README.md)。管理页不按账号自动发现客户端；使用同一个 CPA 密钥的客户端当前没有可靠的主机归属信息。
