#!/usr/bin/env python3
"""Use the node's existing, read-only DeepSeek MCP tool from a terminal."""
import argparse
import json
from pathlib import Path
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workdir", required=True, help="Absolute local project directory")
    parser.add_argument("--prompt", required=True, help="Complete task for DeepSeek")
    parser.add_argument("--file", action="append", default=[], help="Absolute path of a necessary text file; repeatable")
    args = parser.parse_args()
    bridge = Path.home() / ".mcp-ai-bridge.py"
    if not bridge.is_file():
        parser.exit(1, "The local MCP bridge is not installed.\n")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2025-11-25",
                    "capabilities": {}, "clientInfo": {"name": "local-deepseek-terminal", "version": "1"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
         "params": {"name": "ask_deepseek",
                    "arguments": {"workdir": args.workdir, "prompt": args.prompt, "files": args.file}}},
    ]
    try:
        run = subprocess.run([sys.executable, str(bridge)], capture_output=True, check=True,
                             encoding="utf-8", timeout=105,
                             input="\n".join(map(json.dumps, messages)) + "\n")
        replies = [json.loads(line) for line in run.stdout.splitlines()]
        if not any(r.get("id") == 1 and "result" in r for r in replies):
            raise ValueError("MCP initialization missing")
        result = next(r["result"] for r in replies if r.get("id") == 2)
        texts = [c["text"] for c in result["content"] if c.get("type") == "text"]
        if not texts:
            raise ValueError("MCP text result missing")
    except (OSError, ValueError, KeyError, StopIteration, subprocess.SubprocessError):
        parser.exit(1, "The local MCP bridge did not return a DeepSeek result.\n")
    print("\n".join(texts))
    return 1 if result.get("isError") else 0


if __name__ == "__main__":
    sys.exit(main())
