#!/bin/sh
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
export PATH
printf 'FLEET_LINK=online\n'
codex=$(command -v codex 2>/dev/null || true)
if [ -n "$codex" ]; then
    version=$("$codex" --version 2>/dev/null | tr -d '\r' | head -n 1)
    printf 'FLEET_CLI=%s\n' "$version"
    daemon=$("$codex" app-server daemon version 2>/dev/null | tr -d '\r' | head -n 1)
    printf 'FLEET_DAEMON=%s\n' "$daemon"
    mcp=$("$codex" --profile cliproxy-ai-bridge mcp get ai_bridge 2>/dev/null)
    if printf '%s\n' "$mcp" | grep -Eq '^[[:space:]]*enabled: true'; then
        printf 'FLEET_MCP=registered\n'
    else
        printf 'FLEET_MCP=not_detected\n'
    fi
fi
if command -v claude >/dev/null 2>&1; then
    claude_version=$(claude --version 2>/dev/null | tr -d '\r' | head -n 1)
    printf 'FLEET_CLAUDE=%s\n' "$claude_version"
fi
gateway=$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 4 "$1/v1/models" 2>/dev/null)
printf 'FLEET_GATEWAY=%s\n' "$gateway"
