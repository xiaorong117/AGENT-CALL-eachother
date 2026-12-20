#!/usr/bin/env python3
"""Verify that the real Codex and Claude CLI clients use their registered MCP tool."""
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HOME = Path.home()
CLI = HOME / ".local/bin"
CONFIG = HOME / ".config/cliproxy-ai-bridge/settings.json"
MARKER = "local-mcp-witness-39074"


def verify(client, depth, workdir):
    env = dict(os.environ, AI_CALL_DEPTH=str(depth), DISABLE_AUTOUPDATER="1")
    settings = json.loads(CONFIG.read_text())
    executable = settings.get(client + "_executable") or shutil.which(client) or str(CLI / client)
    if client == "codex":
        name = "ask_claude"
        cmd = [executable, "-a", "never", "exec", "--profile", "cliproxy-ai-bridge",
               "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "--json", "-"]
    else:
        name = "ask_codex"
        cmd = [executable, "-p", "--model", settings["claude_model"], "--verbose",
               "--output-format", "stream-json", "--no-session-persistence", "--tools", "Read,Glob,Grep",
               "--allowedTools", "mcp__ai_bridge__" + name]
    inner = "Read the provided marker.txt file and reply only with its exact contents."
    parameters = json.dumps({"workdir": str(workdir), "files": [str(workdir / "marker.txt")],
                             "prompt": inner})
    prompt = (f"For this MCP integration test, call the ai_bridge tool {name} exactly once with these "
              f"arguments: {parameters}. Do not read the file with any other tool. Return the exact "
              "tool result, including the error if it returns one. This user authorizes the tool call.")
    run = subprocess.run(cmd, input=prompt, encoding="utf-8", env=env, cwd=workdir, capture_output=True, timeout=220)
    called = False
    expected = MARKER if depth == 0 else "AI_CALL_DEPTH limit reached (2)"
    got_result = False
    for line in run.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        item = event.get("item", {})
        if (item.get("type") == "mcp_tool_call" and item.get("server") == "ai_bridge"
                and item.get("tool") == name):
            called = True
            result = item.get("result") or item.get("error")
            got_result |= bool(result and expected in json.dumps(result, ensure_ascii=False))
        for block in (event.get("message") or {}).get("content", []):
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use" and block.get("name") == "mcp__ai_bridge__" + name:
                called = True
            if block.get("type") == "tool_result":
                got_result |= expected in json.dumps(block, ensure_ascii=False)
    ok = run.returncode == 0 and called and got_result
    print(f"{'PASS' if ok else 'FAIL'} {client} -> {name} (initial depth {depth}, "
          f"called={called}, expected_tool_result={got_result}, exit={run.returncode})", flush=True)
    if not ok:
        # Inspect only event shapes; model output and process environments are excluded.
        markers = []
        for line in run.stdout.splitlines():
            try:
                e = json.loads(line)
                item = e.get("item") or {}
                markers.append(str(e.get("type")) + (":" + str(item.get("type")) if item else ""))
            except ValueError:
                pass
        print("Observed event types:", ",".join(markers[:30]), flush=True)
    return ok


if __name__ == "__main__":
    depths = (0, 2) if "--check-client-depth" in sys.argv else (0,)
    with tempfile.TemporaryDirectory(prefix="cliproxy-mcp-live-") as tmp:
        path = Path(tmp)
        (path / "marker.txt").write_text(MARKER + "\n")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(verify, client, depth, path)
                    for depth in depths for client in ("codex", "claude")]
            ok = all([task.result() for task in jobs])
    sys.exit(0 if ok else 1)
