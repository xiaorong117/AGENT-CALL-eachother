import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import time
import tomllib
import urllib.error
from urllib.parse import urlsplit
import urllib.request

HOME = Path.home()
ROOT = Path(os.environ.get("CODEX_HOME") or HOME / ".codex").expanduser().resolve()
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}\Z")
MAX_CATALOG = 3 * 1024 * 1024


def models(values):
    return sorted({v for v in values if isinstance(v, str) and MODEL.fullmatch(v)})[:512]


def limited(path, limit):
    with path.open("rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            raise ValueError("not a regular configuration file")
        b = f.read(limit + 1)
    if len(b) > limit:
        raise ValueError("configuration file is too large")
    return b


def digest(b):
    return hashlib.sha256(b).hexdigest()


def catalog(blob):
    doc = json.loads(blob)
    entries = doc.get("models") if isinstance(doc, dict) else None
    if not isinstance(entries, list) or not entries or len(entries) > 512:
        raise ValueError("unexpected model catalog format")
    ids = models(x.get("slug") for x in entries if isinstance(x, dict))
    if len(ids) != len(entries):
        raise ValueError("invalid or duplicate catalog model IDs")
    return doc, ids


def codex_config():
    p = (ROOT / "config.toml").resolve(strict=True)
    if not p.is_relative_to(ROOT):
        raise ValueError("Codex configuration resolves outside CODEX_HOME")
    b = limited(p, 1024 * 1024)
    conf = tomllib.loads(b.decode("utf-8-sig"))
    provider = conf.get("model_provider")
    entry = conf.get("model_providers", {}).get(provider, {})
    u = urlsplit(entry.get("base_url", ""))
    gateway = ""
    if u.scheme in ("http", "https") and u.hostname and not u.username and not u.password:
        gateway = f"{u.scheme}://{u.netloc}{u.path.rstrip('/')}"
    return p, b, conf, gateway


def catalog_config(conf):
    value = conf.get("model_catalog_json")
    if not isinstance(value, str) or not value:
        raise ValueError("node has no configured Codex model catalog")
    p = Path(value).expanduser()
    p = (p if p.is_absolute() else ROOT / p).resolve(strict=True)
    if p.suffix.lower() != ".json" or not p.is_relative_to(ROOT):
        raise ValueError("catalog must be a JSON file inside CODEX_HOME")
    blob = limited(p, MAX_CATALOG)
    _, ids = catalog(blob)
    return p, blob, ids


def cpa_models(path):
    raw = limited(path, 1024 * 1024)
    try:
        import yaml
        cfg = yaml.safe_load(raw)
    except ImportError:
        # macOS includes Ruby; safe YAML parsing and projection happen locally.
        ruby = shutil.which("ruby")
        if not ruby:
            return None
        script = """
cfg = YAML.safe_load(STDIN.read, aliases: false) || {}
out = []
%w[openai-compatibility gemini-api-key codex-api-key claude-api-key vertex-api-key].each do |k|
 Array(cfg[k]).each do |e|
  next unless e.is_a?(Hash) && e["disabled"] != true
  prefix=e["prefix"].to_s
  Array(e["models"]).each do |m|
   n=m.is_a?(Hash) ? (m["alias"].to_s.empty? ? m["name"] : m["alias"]) : m
   if n.is_a?(String); out << n; out << (prefix+"/"+n) unless prefix.empty?; end
  end
 end
end
if cfg["oauth-model-alias"].is_a?(Hash)
 cfg["oauth-model-alias"].each_value do |rows|
  Array(rows).each { |m| out << (m["alias"] || m["name"]) if m.is_a?(Hash) }
 end
end
puts JSON.generate(out)
"""
        read = subprocess.run([ruby, "-ryaml", "-rjson", "-e", script], input=raw,
                              capture_output=True, timeout=4, check=True)
        return models(json.loads(read.stdout))
    if not isinstance(cfg, dict):
        return []
    out = []
    for k in ("openai-compatibility", "gemini-api-key", "codex-api-key", "claude-api-key", "vertex-api-key"):
        entries = cfg.get(k)
        for entry in entries if isinstance(entries, list) else []:
            if not isinstance(entry, dict) or entry.get("disabled") is True:
                continue
            prefix = entry.get("prefix")
            for m in entry.get("models") or []:
                n = (m.get("alias") or m.get("name")) if isinstance(m, dict) else m
                if isinstance(n, str):
                    out.append(n)
                    if isinstance(prefix, str) and prefix:
                        out.append(prefix + "/" + n)
    oauth = cfg.get("oauth-model-alias")
    if isinstance(oauth, dict):
        for entries in oauth.values():
            out.extend((m.get("alias") or m.get("name")) for m in entries or [] if isinstance(m, dict))
    return models(out)


def inspect_files():
    candidates = [
        HOME / ".cli-proxy-api/config.yaml", HOME / ".cli-proxy-api/config.yml",
        HOME / ".config/cliproxyapi/config.yaml", HOME / ".config/cliproxyapi/config.yml",
        HOME / ".config/cliproxyapi/cliproxyapi.conf",
    ]
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA")
        if local:
            candidates.append(Path(local) / "CLIProxyAPI/config.yaml")
    else:
        candidates.extend(map(Path, ["/opt/homebrew/etc/cliproxyapi.conf",
                                     "/usr/local/etc/cliproxyapi.conf", "/etc/cliproxyapi/config.yaml"]))
        # On Linux also detect an explicit -config used by a running CPA process.
        for p in Path("/proc").glob("[0-9]*/comm"):
            try:
                if p.read_text().strip() not in ("cliproxyapi", "cli-proxy-api"):
                    continue
                cmd = p.with_name("cmdline").read_bytes().split(b"\0")
                for i, t in enumerate(cmd[:-1]):
                    if t in (b"-config", b"--config"):
                        candidate = Path(os.fsdecode(cmd[i+1]))
                        if candidate.is_absolute():
                            candidates.insert(0, candidate)
            except OSError:
                continue
    configs = []
    for p in dict.fromkeys(candidates):
        if not p.is_file():
            continue
        item = {"path": str(p), "kind": "CLIProxyAPI", "models": []}
        try:
            aliases = cpa_models(p)
            if aliases is None:
                item["note"] = "此节点没有可用的 YAML 解析器；只确认了配置文件存在"
            else:
                item["models"] = aliases
                item["note"] = "只列出配置文件明确声明的别名，不包含 OAuth 自动发现的模型"
        except (ValueError, OSError, TypeError, subprocess.SubprocessError):
            item["note"] = "配置存在，但无法安全解析别名"
        configs.append(item)
        if len(configs) >= 8:
            break
    return configs


def inspect():
    result = {"catalog": [], "configs": inspect_files()}
    # 401 is the expected response to an unauthenticated CPA discovery request.
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
            "http://127.0.0.1:8317/v1/models", timeout=1.5
        ) as r:
            result["cpaListening"] = r.code == 200 and isinstance(json.load(r).get("data"), list)
    except urllib.error.HTTPError as ex:
        result["cpaListening"] = ex.code == 401
    except (OSError, ValueError, AttributeError):
        result["cpaListening"] = False
    try:
        p, b, conf, gateway = codex_config()
        result["gateway"] = gateway
        result["configPath"] = str(p)
        result["configSHA"] = digest(b)
        cur = conf.get("model")
        if isinstance(cur, str) and MODEL.fullmatch(cur):
            result["defaultModel"] = cur
    except (OSError, ValueError, TypeError, AttributeError):
        result["error"] = "未找到可读取的 Codex 配置"
        return result
    try:
        p, b, ids = catalog_config(conf)
        result.update(catalog=ids, catalogPath=str(p), catalogSHA=digest(b))
    except (OSError, ValueError, TypeError):
        result["error"] = "未找到可读取的 Codex 模型目录"
    return result


def atomic(path, before, after):
    if limited(path, MAX_CATALOG) != before:
        raise ValueError("configuration changed")
    dst = ROOT / "model-fleet-backups"
    dst.mkdir(mode=0o700, exist_ok=True)
    fd, backup = tempfile.mkstemp(prefix=path.name + "." + str(time.time_ns()) + ".", dir=dst)
    with os.fdopen(fd, "wb") as save:
        save.write(before)
    fd, pending = tempfile.mkstemp(prefix=".cpa-model-fleet-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            if os.name != "nt":
                os.fchmod(out.fileno(), stat.S_IMODE(path.stat().st_mode))
            out.write(after)
            out.flush()
            os.fsync(out.fileno())
        os.replace(pending, path)
    finally:
        if os.path.exists(pending):
            os.unlink(pending)
    return str(backup)


def apply(req):
    p, before, conf, gateway = codex_config()
    cp, catalog_before, ids = catalog_config(conf)
    if (str(p) != req["configPath"] or str(cp) != req["catalogPath"]
            or gateway != req["gateway"] or digest(before) != req["configSHA"]
            or digest(catalog_before) != req["catalogSHA"]):
        raise ValueError("configuration changed since preview")
    if req["mode"] == "catalog":
        import base64
        payload = base64.b64decode(req["payload"], validate=True)
        _, updated = catalog(payload)
        if len(payload) > MAX_CATALOG or conf.get("model") not in updated:
            raise ValueError("catalog would remove the active default")
        return {"backup": atomic(cp, catalog_before, payload)}
    if req["mode"] != "default" or req["model"] not in ids:
        raise ValueError("model not in the local catalog")
    # Modify only the one existing top-level assignment and verify the full TOML afterward.
    text = before.decode("utf-8-sig")
    header = re.search(r"(?m)^[ \t]*\[", text)
    end = header.start() if header else len(text)
    prefix, count = re.subn(r'(?m)^([ \t]*model[ \t]*=[ \t]*)("[^"\r\n]*"|\'[^\'\r\n]*\')(?=[ \t]*(?:#|\r?$))',
                            lambda m: m[1]+json.dumps(req["model"]), text[:end])
    updated = prefix + text[end:]
    expect = dict(conf, model=req["model"])
    if count != 1 or tomllib.loads(updated) != expect:
        raise ValueError("can't safely edit the top-level model key")
    encoding = "utf-8-sig" if before.startswith(b"\xef\xbb\xbf") else "utf-8"
    return {"backup": atomic(p, before, updated.encode(encoding))}


def main(req):
    try:
        result = inspect() if req["mode"] == "probe" else apply(req)
    except (OSError, ValueError, TypeError, KeyError) as err:
        # Do not echo parsing errors, request bodies, or configuration contents.
        result = {"error": "配置已变化或无法安全修改，未应用更新",
                  "reason": type(err).__name__}
    print("FLEET_MODELS=" + json.dumps(result, ensure_ascii=True), flush=True)
