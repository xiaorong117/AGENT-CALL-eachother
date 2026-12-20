#!/usr/bin/env python3
"""Verify the deployed MCP protocol and selected real tools on the current node."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

BRIDGE = str(Path.home() / ".mcp-ai-bridge.py")
EXPECTED = ("ask_codex", "ask_deepseek", "ask_claude")


def request(id_, method, params=None):
    return {"jsonrpc": "2.0", "id": id_, "method": method, "params": params or {}}


def session(*msgs, depth=0):
    env = dict(os.environ, AI_CALL_DEPTH=str(depth))
    result = subprocess.run([sys.executable, BRIDGE], env=env, encoding="utf-8", timeout=215,
                            input="\n".join(map(json.dumps, msgs)) + "\n", capture_output=True, check=True)
    return [json.loads(line) for line in result.stdout.splitlines()]


def tool(name, workspace, prompt, with_file=False):
    params = {"workdir": str(workspace), "prompt": prompt}
    if with_file:
        params["files"] = [str(workspace / "marker.txt")]
    return request(1, "tools/call", {"name": name, "arguments": params})


def main(tools):
    if set(tools) - set(EXPECTED):
        raise SystemExit("Pass one or more names: " + ", ".join(EXPECTED))
    init, listing = session(request(1, "initialize", {"protocolVersion": "2025-03-26"}),
                            {"jsonrpc": "2.0", "method": "notifications/initialized"},
                            request(2, "tools/list"))
    assert init["result"]["protocolVersion"] == "2025-03-26"
    assert {t["name"] for t in listing["result"]["tools"]} == set(EXPECTED)
    with tempfile.TemporaryDirectory(prefix="cliproxy-mcp-test-") as tmp:
        workspace = Path(tmp)
        marker = "bridge-marker-71842"
        (workspace / "marker.txt").write_text(marker + "\n")
        for name in EXPECTED:
            blocked, = session(tool(name, workspace, "This call must be blocked."), depth=2)
            assert blocked["result"]["isError"]
            assert "AI_CALL_DEPTH limit" in blocked["result"]["content"][0]["text"]
        print("PASS MCP handshake, three advertised tools, and depth cap", flush=True)

        def verify(name):
            args = tool(name, workspace, "Read marker.txt. Reply only with the exact marker in the file.",
                        with_file=True)
            result, = session(args)
            payload = result["result"]
            answer = payload["content"][0]["text"]
            passed = not payload.get("isError") and marker in answer
            print(("PASS " if passed else "FAIL ") + name +
                  ("" if passed else ": " + (answer if payload.get("isError") else "unexpected reply")), flush=True)
            return passed

        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            return 0 if all(list(pool.map(verify, tools))) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
