#!/usr/bin/env python3
"""Install on a Linux execution node. Read the gateway key from stdin."""
import argparse
import csv
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import tomllib
from urllib.parse import urlsplit

HOME = Path.home()
ROOT = Path(__file__).resolve().parent
CONF = HOME / ".config/cliproxy-ai-bridge"
BIN = HOME / ".local/bin"
BRIDGE = HOME / ".mcp-ai-bridge.py"
CODEX = Path(os.environ.get("CODEX_HOME") or HOME / ".codex").expanduser()
CLAUDE = HOME / ".claude"
SERVER = "ai_bridge"
PROFILE = "cliproxy-ai-bridge"
BACKUP = CONF / "backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
ENV = """# Source in bash on an AI execution node.
export CLIPROXY_HOST="@GATEWAY@"
export OPENAI_BASE_URL="@GATEWAY@/v1"
export ANTHROPIC_BASE_URL="@GATEWAY@"
export NO_PROXY="@NO_PROXY@"
export no_proxy="$NO_PROXY"
if [ -r "$HOME/.config/cliproxy-ai-bridge/gateway.key" ]; then
    IFS= read -r CLIPROXY_API_KEY < "$HOME/.config/cliproxy-ai-bridge/gateway.key"
    export CLIPROXY_API_KEY
    export ANTHROPIC_AUTH_TOKEN="$CLIPROXY_API_KEY"
fi
case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="$HOME/.local/bin:$PATH" ;;
esac
"""
POWERSHELL_ENV = """# Dot-source in PowerShell on this execution node.
$env:CLIPROXY_HOST = '@GATEWAY@'
$env:OPENAI_BASE_URL = "$env:CLIPROXY_HOST/v1"
$env:ANTHROPIC_BASE_URL = $env:CLIPROXY_HOST
$env:NO_PROXY = '@NO_PROXY@'
$bridgeKey = Join-Path $HOME '.config/cliproxy-ai-bridge/gateway.key'
if (Test-Path -LiteralPath $bridgeKey) {
    $env:CLIPROXY_API_KEY = (Get-Content -Raw -LiteralPath $bridgeKey).Trim()
    $env:ANTHROPIC_AUTH_TOKEN = $env:CLIPROXY_API_KEY
}
$bridgeBin = Join-Path $HOME '.local/bin'
if (($env:PATH -split ';') -notcontains $bridgeBin) {
    $env:PATH = "$bridgeBin;$env:PATH"
}
"""
RULES = """## Local model collaboration

- When the user asks for DeepSeek (including “让 DeepSeek 干活”), call `mcp__ai_bridge__ask_deepseek` directly with the full task in `prompt`. Do not select DeepSeek through `spawn_agent`, `followup_task`, or a model switch. If the current tool picker lacks the MCP tool, its read-only terminal entry point calls the same local MCP server: `python3 "$HOME/.mcp-ask-deepseek.py" --workdir /absolute/project --prompt "task text" --file /absolute/inventory.txt`. Omit `--file` when no file is needed. If neither route is available, tell the user; do not silently substitute yourself or another agent.
- For Claude and Codex collaboration, use the local `ai_bridge` MCP tools `ask_claude` and `ask_codex`. Do not delegate to the same agent you are running. No SSH or external orchestrator is needed for these calls.
- Pass the absolute local `workdir`, a focused `prompt`, and only necessary absolute file paths in `files`. Keep file processing, code and numerical computation on this node. DeepSeek receives any listed text file contents through the gateway; omit credentials, sensitive files, and large or binary data. Prefer locally generated summaries for large datasets.
- For a directory cleanup survey, collect a short inventory locally and give DeepSeek that inventory in the prompt or as an explicitly listed text file. DeepSeek can classify it, but cannot move or delete files. Check running jobs before touching their files or outputs.
- A request for DeepSeek to delete, move, or empty a trash folder does not authorize the primary agent to carry out that deletion when DeepSeek cannot. Tell the user what DeepSeek can review and obtain a distinct request before destructive work.
- Leave `allow_write` off unless the user requested edits and the delegated task needs them. Avoid two agents writing the same file at once. Do not retry a call rejected by the depth limit or reset `AI_CALL_DEPTH`.
"""


def atomic(path, content, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.read_bytes() == content and stat.S_IMODE(path.stat().st_mode) == mode:
        return
    if path.exists():
        try:
            relative = path.relative_to(HOME)
        except ValueError:
            relative = Path("external-codex-home") / path.name
        backup = BACKUP / relative
        backup.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, backup)
    fd, pending = tempfile.mkstemp(prefix=".ai-bridge-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            if os.name != "nt":
                os.fchmod(file.fileno(), mode)
            file.write(content)
        # Preserve symlink destinations in dotfile setups rather than replacing the link itself.
        os.replace(pending, path)
    finally:
        if os.path.exists(pending):
            os.unlink(pending)


def safe_path(path):
    return path.resolve() if path.is_symlink() else path


def text(path, s, default_mode=0o600):
    path = safe_path(path)
    atomic(path, s.encode(), stat.S_IMODE(path.stat().st_mode) if path.exists() else default_mode)


def restrict_config_dir():
    if os.name != "nt":
        CONF.chmod(0o700)
        return
    raw = subprocess.check_output(["whoami.exe", "/user", "/fo", "csv", "/nh"])
    sid = next(csv.reader(raw.decode(errors="replace").strip().splitlines()))[1]
    if not re.fullmatch(r"S-1-[0-9-]+", sid):
        raise SystemExit("Unable to identify the current Windows user for credential storage.")
    subprocess.run(["icacls.exe", str(CONF), "/inheritance:r", "/grant:r", f"*{sid}:(OI)(CI)F"],
                   stdout=subprocess.DEVNULL, check=True)


def update(path, content, at_top=False):
    begin = "# >>> cliproxy-ai-bridge >>>"
    end = "# <<< cliproxy-ai-bridge <<<"
    raw = path.read_text() if path.exists() else ""
    if begin in raw:
        before, tail = raw.split(begin, 1)
        if end not in tail:
            raise SystemExit(f"Unclosed managed block in {path.name}.")
        _, after = tail.split(end, 1)
        if at_top:
            raw = before + after.lstrip("\n")
        else:
            raw = before.rstrip("\n") + after
    block = f"{begin}\n{content.rstrip()}\n{end}\n"
    proposed = block + "\n" + raw if at_top else raw.rstrip("\n") + ("\n\n" if raw.strip() else "") + block
    if path.suffix == ".toml":
        tomllib.loads(proposed)
    text(path, proposed)


def configure(key, options):
    if not key or any(c.isspace() for c in key):
        raise SystemExit("Pass a gateway key on standard input.")
    if not Path(sys.executable).is_absolute():
        raise SystemExit("An absolute Python interpreter path is required.")
    settings_path = CONF / "settings.json"
    previous_settings = json.loads(settings_path.read_text()) if settings_path.is_file() else {}
    gateway = options.gateway or previous_settings.get("gateway") or os.getenv("CLIPROXY_HOST", "")
    try:
        parsed = urlsplit(gateway)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname
                or not re.fullmatch(r"[a-zA-Z0-9.\[\]:-]+", parsed.netloc)
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment
                or (parsed.port is not None and not 1 <= parsed.port <= 65535)
                or any(c.isspace() for c in gateway)):
            raise ValueError
    except ValueError:
        raise SystemExit("Pass --gateway with the CLIProxyAPI origin, without /v1.")
    gateway = f"{parsed.scheme}://{parsed.netloc}"
    no_proxy = ",".join(dict.fromkeys(("localhost", "127.0.0.1", parsed.hostname, "100.64.0.0/10")))
    settings = {"gateway": gateway}
    for kind, default in (("codex", "gpt-5.6-sol"), ("claude", "claude-haiku-4-5-20251001"),
                          ("deepseek", "ds/deepseek-flash")):
        field = kind + "_model"
        model = getattr(options, field) or previous_settings.get(field) or default
        if not isinstance(model, str) or not re.fullmatch(r"[a-zA-Z0-9._:/-]{1,120}", model):
            raise SystemExit(f"Invalid {kind} model identifier.")
        settings[field] = model
    for kind in ("codex", "claude"):
        field = kind + "_executable"
        binary = getattr(options, field) or previous_settings.get(field)
        if binary:
            p = Path(binary).expanduser()
            if not p.is_absolute() or not p.is_file() or (os.name == "nt" and p.suffix.lower() != ".exe"):
                raise SystemExit(f"Pass a native absolute path for --{kind}-executable.")
            settings[field] = str(p)
    CONF.mkdir(parents=True, mode=0o700, exist_ok=True)
    restrict_config_dir()
    BACKUP.parent.mkdir(mode=0o700, exist_ok=True)
    q = json.dumps
    config = CODEX / "config.toml"
    if config.exists():
        previous = tomllib.loads(config.read_text())
        if SERVER in previous.get("mcp_servers", {}) and "# >>> cliproxy-ai-bridge >>>" not in config.read_text():
            raise SystemExit("A non-managed Codex MCP server already uses the name ai_bridge.")
    update(config, f"""
[model_providers.cliproxy_bridge]
name = "CLIProxyAPI (Tailscale)"
base_url = {q(gateway + "/v1")}
env_key = "CLIPROXY_API_KEY"
wire_api = "responses"
supports_websockets = false

[mcp_servers.{SERVER}]
command = {q(sys.executable)}
args = [{q(str(BRIDGE))}]
env_vars = ["AI_CALL_DEPTH", "CODEX_HOME", "PATH", "NO_PROXY", "no_proxy"]
startup_timeout_sec = 10
tool_timeout_sec = 200
""")
    profile = CODEX / (PROFILE + ".config.toml")
    if profile.exists() and "# >>> cliproxy-ai-bridge >>>" not in profile.read_text():
        raise SystemExit("A non-managed Codex profile already uses the requested profile name.")
    update(profile, f'model_provider = "cliproxy_bridge"\nmodel = {q(settings["codex_model"])}\n\n'
           '[mcp_servers.ai_bridge]\ndefault_tools_approval_mode = "approve"')
    atomic(safe_path(CONF / "gateway.key"), (key + "\n").encode(), 0o600)
    text(settings_path, json.dumps(settings, indent=2) + "\n")
    atomic(safe_path(BRIDGE), (ROOT / ".mcp-ai-bridge.py").read_bytes(), 0o700)
    atomic(safe_path(HOME / ".mcp-ask-deepseek.py"), (ROOT / "ask-deepseek.py").read_bytes(), 0o700)
    if os.name == "nt":
        text(CONF / "env.ps1", POWERSHELL_ENV.replace("@GATEWAY@", gateway).replace("@NO_PROXY@", no_proxy))
    else:
        text(CONF / "env.sh", ENV.replace("@GATEWAY@", gateway).replace("@NO_PROXY@", no_proxy))
        source = '[ ! -r "$HOME/.config/cliproxy-ai-bridge/env.sh" ] || . "$HOME/.config/cliproxy-ai-bridge/env.sh"'
        if Path(os.getenv("SHELL", "")).name == "zsh":
            update(HOME / ".zshrc", source, at_top=True)
        else:
            update(HOME / ".bashrc", source, at_top=True)
            profile_path = next((p for p in (HOME / ".bash_profile", HOME / ".bash_login", HOME / ".profile")
                                 if p.exists()), HOME / ".profile")
            update(profile_path, source, at_top=True)
    update(CODEX / "AGENTS.md", RULES)
    update(CLAUDE / "CLAUDE.md", RULES)
    print("Bridge, Codex MCP, profile, global rules and shell environment installed.")


def register_claude():
    settings_path = CONF / "settings.json"
    settings = json.loads(settings_path.read_text()) if settings_path.exists() else {}
    claude = settings.get("claude_executable") or shutil.which(
        "claude", path=str(BIN) + os.pathsep + os.environ.get("PATH", os.defpath))
    if not claude:
        raise SystemExit("Install Claude Code, then rerun install-node.py --register-claude.")
    config = HOME / ".claude.json"
    if config.exists():
        data = json.loads(config.read_text())
        entry = data.get("mcpServers", {}).get(SERVER)
        if entry:
            if entry.get("command") == sys.executable and entry.get("args") == [str(BRIDGE)]:
                print("Claude user scope MCP already registered.")
                return
            raise SystemExit("A different Claude MCP server already uses the name ai_bridge.")
        backup = BACKUP / ".claude.json"
        backup.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(config, backup)
    subprocess.run([claude, "mcp", "add", "--scope", "user", "--transport", "stdio", SERVER,
                    "--", sys.executable, str(BRIDGE)], check=True)
    print("Claude user scope MCP registered.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", help="CLIProxyAPI origin, for example http://proxy-host:8317")
    parser.add_argument("--codex-model", help="Model ID exposed by the gateway's Responses endpoint")
    parser.add_argument("--claude-model", help="Model ID exposed by the gateway's Messages endpoint")
    parser.add_argument("--deepseek-model", help="Model ID exposed by the gateway's Chat Completions endpoint")
    parser.add_argument("--codex-executable", help="Absolute path to the native Codex CLI")
    parser.add_argument("--claude-executable", help="Absolute path to the native Claude Code CLI")
    parser.add_argument("--register-claude", action="store_true", help="Register the installed bridge with Claude Code")
    args = parser.parse_args()
    if args.register_claude:
        register_claude()
    else:
        configure(sys.stdin.readline(10001).strip(), args)
