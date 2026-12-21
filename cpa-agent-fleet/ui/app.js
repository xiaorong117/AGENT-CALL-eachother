"use strict";

/*
 * CPA Agent Fleet 管理页。
 * 约定：所有后端/节点提供的文本只经 textContent 写入 DOM；不使用 innerHTML、内联样式或 eval。
 * 管理密钥只保存在内存变量 S.key 中；持久化仅经 window.fleetCredentials（加密 IndexedDB）。
 */

const $ = id => document.getElementById(id);
const API = "/v0/management/plugins/cpa-agent-fleet";
const PLATFORMS = { mac: "macOS", windows: "Windows", wsl: "WSL" };
const VERSION = /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/;
const MODEL_FRESH_MS = 20 * 60 * 1000;   // models.go：预览要求节点与网关在 20 分钟内检测过
const RELEASE_FRESH_MS = 30 * 60 * 1000; // fleet.go：升级要求官方版本信息在 30 分钟内
const BODY_LIMIT = 1024;                 // routes.go decodeBody 的请求体上限
const CHIP_LIMIT = 60;

const creds = (() => {
  const c = window.fleetCredentials;
  return c && typeof c.read === "function" && typeof c.save === "function" && typeof c.forget === "function" ? c : null;
})();
const credsAvailable = !!(creds && creds.available);

let samePanel = true;
if (window.parent !== window) {
  try { samePanel = window.parent.location.origin === location.origin; }
  catch (_) { samePanel = false; }
}

const S = {
  key: "", keySource: "", epoch: 0, boot: 0, connecting: false,
  saved: "unknown", credBusy: false,          // saved: unknown | yes | no | error
  view: "nodes",
  fleet: null, fleetTimer: 0, fleetSeq: 0, fleetShown: 0,
  models: null, modelsRequested: false, modelTimer: 0, modelSeq: 0, modelShown: 0,
  busy: { nodes: false, models: false },      // models: false | "refresh" | "preview" | "apply"
  selected: new Set(), pickedModel: "", formRev: 0,
  plan: null, planSig: "", planError: "", planTimer: 0,
  applied: null,
  query: "", filter: "all",
};

/* ======================= 通用工具 ======================= */

// 子项为字符串时作为文本节点插入，不解析 HTML。
function el(tag, cls, ...kids) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of kids) if (k !== null && k !== undefined && k !== false && k !== "") e.append(k);
  return e;
}

function pill(text, tone = "neutral") { return el("span", "pill " + tone, text); }

function btn(text, onClick, cls = "", attrs = {}) {
  const b = el("button", cls, text);
  b.type = "button";
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "disabled") b.disabled = !!v;
    else if (v !== undefined && v !== null && v !== false && v !== "") b.setAttribute(k, String(v));
  }
  b.addEventListener("click", onClick);
  return b;
}

function isZero(v) { return !v || typeof v !== "string" || v.startsWith("0001"); }

function ageMs(v) {
  if (isZero(v)) return Infinity;
  const t = Date.parse(v);
  return Number.isNaN(t) ? Infinity : Date.now() - t;
}

const fmtTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtClock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function timeText(v) {
  if (isZero(v)) return "尚未检测";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "时间未知" : fmtTime.format(d);
}

function platformName(p) { return PLATFORMS[p] || p || "未知平台"; }

// JS 显式指定的 smooth 滚动不受 CSS 控制，需手动遵守“减少动态效果”偏好。
const reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
function reveal(node) {
  node.scrollIntoView({ block: "nearest", behavior: reducedMotion && reducedMotion.matches ? "auto" : "smooth" });
}

function via(n) {
  if (n.platform === "mac" && !n.ssh) return "本机读取";
  return "SSH " + (n.ssh || "?") + (n.jump ? " · 经 " + n.jump : "");
}

function notice(msg, tone = "") {
  const n = $("notice");
  n.textContent = msg || "";
  n.className = "notice" + (msg && tone ? " " + tone : "");
  n.hidden = !msg;
}

// 操作成功后只清掉旧的错误提示，不覆盖其他成功/提醒消息（例如“已保存密钥”）。
function clearBadNotice() {
  if ($("notice").classList.contains("bad")) notice("");
}

function gateStatus(msg, tone = "") {
  const g = $("gate-status");
  g.textContent = msg || "";
  g.className = "gate-status" + (msg && tone ? " " + tone : "");
}

function flash(msg, tone = "") {
  const f = $("m-flash");
  f.textContent = msg || "";
  f.className = "flash" + (msg && tone ? " " + tone : "");
  f.hidden = !msg;
}

// 轮询会重建列表：记住焦点与展开的 <details>，重建后恢复，避免键盘用户“掉焦点”。
function rerender(container, render) {
  const active = document.activeElement;
  const fk = active && container.contains(active) ? active.dataset.fk : "";
  const open = new Set([...container.querySelectorAll("details[open][data-dk]")].map(d => d.dataset.dk));
  render();
  for (const d of container.querySelectorAll("details[data-dk]")) if (open.has(d.dataset.dk)) d.open = true;
  if (!fk) return;
  let target = container.querySelector('[data-fk="' + CSS.escape(fk) + '"]');
  if (!target || target.disabled) {
    const prefix = fk.split(":")[0] + ":";
    target = [...container.querySelectorAll("[data-fk]")].find(x => x.dataset.fk.startsWith(prefix) && !x.disabled);
  }
  if (target) target.focus({ preventScroll: true });
}

function chipList(items, cls = "", limit = CHIP_LIMIT) {
  const ul = el("ul", "chips");
  for (const i of items.slice(0, limit)) ul.append(el("li", cls, i));
  if (items.length > limit) ul.append(el("li", "more", "另有 " + (items.length - limit) + " 个"));
  if (!items.length) ul.append(el("li", "more", "无"));
  return ul;
}

/* ======================= 确认对话框 ======================= */

let askResolve = null;

function ask({ title, intro = "", items = [], notes = [], ok = "确认" }) {
  const d = $("ask");
  if (d.open) return Promise.resolve(false);
  $("ask-title").textContent = title;
  $("ask-intro").textContent = intro;
  $("ask-intro").hidden = !intro;
  $("ask-list").replaceChildren(...items.map(parts => el("li", "", ...[].concat(parts))));
  $("ask-list").hidden = !items.length;
  $("ask-notes").replaceChildren(...notes.filter(Boolean).map(t => el("p", "callout", t)));
  $("ask-notes").hidden = !notes.filter(Boolean).length;
  $("ask-ok").textContent = ok;
  d.returnValue = "cancel";
  return new Promise(resolve => {
    askResolve = resolve;
    d.showModal();
    $("ask-cancel").focus();
  });
}

$("ask").addEventListener("close", () => {
  const r = askResolve;
  askResolve = null;
  if (r) r($("ask").returnValue === "ok");
});
$("ask-ok").addEventListener("click", () => $("ask").close("ok"));
$("ask-cancel").addEventListener("click", () => $("ask").close("cancel"));
$("detail-close").addEventListener("click", () => $("details").close());

/* ======================= 请求 ======================= */

function authMessage() {
  return S.keySource === "saved"
    ? "此浏览器保存的管理密钥未通过 CPA 认证，可能已经更换。请手动输入新密钥；如不再需要，可以忘记已保存密钥。"
    : "管理认证未通过。请确认使用的是 CPA 管理密钥。";
}

async function request(path, body) {
  const epoch = S.epoch;
  const headers = { Authorization: "Bearer " + S.key, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let r;
  try {
    r = await fetch(API + path, {
      method: body === undefined ? "GET" : "POST", headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store", credentials: "same-origin", redirect: "error",
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15000) : undefined,
    });
  } catch (e) {
    if (epoch !== S.epoch) return null;
    throw new Error(e && e.name === "TimeoutError" ? "管理接口响应超时，请稍后重试" : "无法连接 CPA 管理接口");
  }
  if (epoch !== S.epoch) return null;
  if (r.status === 401 || r.status === 403) {
    lock(authMessage(), "bad");
    return null;
  }
  const data = await r.json().catch(() => null);
  if (epoch !== S.epoch) return null;
  if (!r.ok || !data || typeof data !== "object") {
    const msg = data && typeof data.error === "string" && data.error ? data.error : "管理接口暂不可用（HTTP " + r.status + "）";
    throw new Error(msg);
  }
  return data;
}

/* ======================= 连接、锁定与密钥保存 ======================= */

function credUnavailableReason() {
  if (!creds) return "保存组件没有加载，无法在此浏览器记住密钥；每次打开请手动输入。";
  if (!window.isSecureContext) return "当前页面不是安全上下文（需要 HTTPS 或 localhost），浏览器不提供可安全保存密钥的能力；每次打开请手动输入。";
  if (!(window.crypto && window.crypto.subtle)) return "此浏览器不支持 WebCrypto，无法加密保存密钥；每次打开请手动输入。";
  if (!window.indexedDB) return "此浏览器禁用了 IndexedDB（例如隐私浏览模式），无法保存密钥；每次打开请手动输入。";
  return "此浏览器环境不支持安全保存密钥；每次打开请手动输入。";
}

function renderCredUI() {
  const rem = $("remember");
  rem.disabled = !credsAvailable || S.connecting;
  if (!credsAvailable) rem.checked = false;
  $("remember-note").textContent = credsAvailable
    ? "仅在 CPA 认证成功后保存：用本机生成、不可导出的 AES-GCM 密钥加密，存放在当前站点的 IndexedDB 中，只有此浏览器和此来源可以读取。"
    : credUnavailableReason();
  const has = credsAvailable && (S.saved === "yes" || S.saved === "error");
  $("saved-row").hidden = !has;
  $("saved-text").textContent = S.saved === "error" ? "此浏览器有一个无法读取的已保存密钥。" : "此浏览器已加密保存一个管理密钥。";
  $("use-saved").hidden = S.saved !== "yes";
  $("use-saved").disabled = S.credBusy || S.connecting;
  $("forget").disabled = S.credBusy;
  $("connect").disabled = S.connecting;
  $("connect").textContent = S.connecting ? "连接中…" : "连接";
  $("forget-top").hidden = !has || !S.key || $("dashboard").hidden;
  $("forget-top").disabled = S.credBusy;
}

function resetModelsUI() {
  for (const id of ["m-gw-list", "m-cards", "m-targets", "m-model", "m-plan-list", "m-plan-counts", "m-result-list", "n-rows", "detail-content"]) $(id).replaceChildren();
  delete $("m-model").dataset.sig;
  $("m-plan").hidden = true;
  $("m-result").hidden = true;
  $("m-search").value = "";
  $("m-filter").value = "all";
  for (const id of ["m-gw-count", "m-preview-why", "m-plan-why", "n-updated", "m-updated"]) $(id).textContent = "";
  for (const s of document.querySelectorAll(".stats strong")) s.textContent = "—";
  $("m-gw-pill").textContent = "未检测";
  $("m-gw-pill").className = "pill neutral";
  $("m-gw-detail").textContent = "尚未读取";
  flash("");
}

function lock(message = "", tone = "bad", focusKey = false) {
  S.epoch++;
  S.boot++;
  clearTimeout(S.fleetTimer);
  clearTimeout(S.modelTimer);
  clearTimeout(S.planTimer);
  Object.assign(S, {
    key: "", keySource: "", connecting: false, fleet: null, models: null, modelsRequested: false,
    plan: null, planSig: "", planError: "", applied: null, query: "", filter: "all", pickedModel: "",
  });
  S.busy.nodes = false;
  S.busy.models = false;
  S.selected.clear();
  S.formRev++;
  if ($("ask").open) $("ask").close("cancel");
  if ($("details").open) $("details").close();
  $("key").value = "";
  $("remember").checked = false;
  resetModelsUI();
  $("gate").hidden = !samePanel;
  $("dashboard").hidden = true;
  $("lock").hidden = true;
  setView("nodes", false);
  gateStatus("");
  renderCredUI();
  notice(message, message ? tone : "");
  if (focusKey && samePanel) $("key").focus();
}

function showDashboard() {
  const wasHidden = $("dashboard").hidden;
  $("gate").hidden = true;
  $("dashboard").hidden = false;
  $("lock").hidden = false;
  renderCredUI();
  if (wasHidden) $("tab-" + S.view).focus({ preventScroll: true });
}

async function rememberKey(secret) {
  if (!credsAvailable) return;
  try {
    await creds.save(secret);
    S.saved = "yes";
    notice("已在此浏览器加密保存管理密钥，下次打开会自动连接。", "ok");
  } catch (_) {
    notice("管理密钥未能保存到此浏览器，本次连接不受影响；下次需要手动输入。", "warn");
  }
  renderCredUI();
}

async function connect(secret, source, remember) {
  if (!samePanel || !secret) return;
  S.epoch++;
  S.boot++;
  clearTimeout(S.fleetTimer);
  clearTimeout(S.modelTimer);
  const epoch = S.epoch;
  S.key = secret;
  S.keySource = source;
  S.connecting = true;
  notice("");
  gateStatus(source === "saved" ? "正在使用此浏览器保存的密钥连接…" : "正在连接…");
  renderCredUI();
  try {
    const seq = ++S.fleetSeq;
    const data = await request("/state");
    if (!data || epoch !== S.epoch) return;
    S.fleetShown = seq;
    S.connecting = false;
    gateStatus("");
    drawFleet(data);
  } catch (e) {
    if (epoch !== S.epoch) return;
    lock(source === "saved"
      ? "使用已保存的密钥连接失败：" + e.message + "。可以稍后重试，或手动输入密钥。"
      : "连接失败：" + e.message, "bad");
    return;
  }
  if (remember) rememberKey(secret);
  const list = fleetNodes();
  if (list.length && list.every(n => !n.link && !n.busy)) fleetAction("/refresh", { node: "" });
}

async function useSaved(quiet) {
  if (!credsAvailable || S.connecting || S.credBusy) return;
  const token = ++S.boot;
  S.credBusy = true;
  renderCredUI();
  let secret = "";
  try {
    secret = await creds.read();
    S.saved = secret ? "yes" : "no";
  } catch (_) {
    S.saved = "error";
    if (token === S.boot) gateStatus("无法读取此浏览器保存的密钥（可能已被浏览器清除或损坏）。请手动输入；也可以忘记已保存密钥。", "warn");
  } finally {
    S.credBusy = false;
    renderCredUI();
  }
  if (token !== S.boot || S.key) return;   // 用户已开始手动连接或页面已变化
  if (secret) connect(secret, "saved", false);
  else if (!quiet && S.saved === "no") gateStatus("此浏览器没有保存的管理密钥，请手动输入。", "warn");
}

async function forgetKey() {
  if (!creds || S.credBusy) return;
  S.credBusy = true;
  renderCredUI();
  try {
    await creds.forget();
    S.saved = "no";
    S.credBusy = false;
    lock("已忘记此浏览器保存的管理密钥，并清除了本页内存中的密钥。", "ok", true);
  } catch (_) {
    S.credBusy = false;
    const msg = "未能删除已保存的密钥：浏览器凭据存储暂时不可用。可以稍后重试，或在浏览器设置中清除此站点数据。";
    if ($("gate").hidden) notice(msg, "warn"); else gateStatus(msg, "warn");
    renderCredUI();
  }
}

/* ======================= Agent 节点 ======================= */

const fleetNodes = () => (S.fleet && S.fleet.nodes) || [];
const nodeById = id => fleetNodes().find(n => n.id === id);

function fleetPending() {
  return !!S.fleet && (!!S.fleet.checkingRelease || fleetNodes().some(n => n.busy));
}

function releaseStale() {
  const a = ageMs(S.fleet && S.fleet.latestChecked);
  return Number.isFinite(a) && a > RELEASE_FRESH_MS - 30000;
}

// 后端 canUpgrade/upgradeReason 为准；仅补充后端快照未体现的 30 分钟版本时效。
function cliReason(n) {
  if (!n.canUpgrade) return n.upgradeReason || "当前不可升级";
  if (releaseStale()) return "官方版本信息已超过 30 分钟，请先点“检测全部”";
  return "";
}

function linkState(n) {
  if (n.busy === "upgrade") return ["升级 CLI 中", "working"];
  if (n.busy === "probe") return ["检测中", "working"];
  if (n.link === "online") return n.error ? ["在线 · 部分未完成", "warn"] : ["在线", "good"];
  if (n.link === "offline") return ["不可达", "down"];
  return ["未检测", "neutral"];
}

function gatewayInfo(n) {
  if (n.link !== "online") return ["—", "", ""];
  if (n.gateway === 200) return ["可达", "good", "HTTP 200"];
  if (n.gateway === 401) return ["可达", "good", "未带密钥探测，401 属正常"];
  if (n.gateway) return ["HTTP " + n.gateway, "down", "网关返回异常状态"];
  return ["未确认", "warn", "没有拿到网关响应"];
}

function mcpInfo(n) {
  if (n.link !== "online") return ["—", "", ""];
  if (n.mcp === "registered") return ["已注册", "good", "ai_bridge"];
  if (n.mcp === "not_detected") return ["未发现", "warn", "Codex 找不到 ai_bridge"];
  return ["未知", "neutral", ""];
}

function actionTone(text) {
  if (/^(升级未完成|未应用)|失败|错误/.test(text)) return "t-bad";
  if (/尚未核实/.test(text)) return "t-warn";
  return "t-good";
}

// 字段标签是真实文本：宽屏表格中隐藏（由列标题说明），窄屏卡片式行中显示。
// 对读屏隐藏，因为列标题已通过 role=columnheader 关联，避免重复朗读。
function td(label, cls, ...kids) {
  const tag = label ? el("span", "cell-label", label) : null;
  if (tag) tag.setAttribute("aria-hidden", "true");
  const c = el("td", cls, tag, ...kids);
  c.setAttribute("role", "cell");
  if (label) c.dataset.label = label;
  return c;
}

// 表格只在需要注意时显示说明；正常状态的说明（如“401 属正常”）留在详情对话框里，避免每行重复。
function stateCell(label, cls, [text, tone, hint]) {
  if (!tone) return td(label, cls, el("span", "dim", text));
  return td(label, cls, pill(text, tone), hint && tone !== "good" ? el("small", "line", hint) : null);
}

// 后端返回的 Claude 版本形如 “2.1.353 (Claude Code)”；列标题已说明是 Claude Code，表格里只显示版本号。
function claudeVersion(v) {
  return String(v).replace(/\s*\(Claude Code\)\s*$/i, "") || String(v);
}

function fleetRow(n) {
  const id = n.id;
  const name = n.label || id;
  const online = n.link === "online";
  const reason = cliReason(n);
  const latest = S.fleet.latest;

  const nodeCell = td("", "c-node",
    el("div", "node-name", el("strong", "", name), pill(...linkState(n))),
    el("small", "line", platformName(n.platform) + " · " + (n.ssh ? "SSH " + n.ssh + (n.jump ? " · 经 " + n.jump : "") : "本机")),
    n.error ? el("small", "line t-bad", n.error) : null,
    n.action ? el("small", "line " + actionTone(n.action), n.action) : null);

  // 已是最新稳定版时用一个“最新”标签代替整句说明；说明仍保留给读屏（作为升级按钮的 aria-describedby）。
  const isLatest = !!reason && !!n.cli && VERSION.test(latest || "") && n.cli === latest;
  const why = reason ? el("small", isLatest ? "sr" : "line", reason) : null;
  if (why) why.id = "why-" + id;
  const cliCell = td("Codex CLI", "c-cli",
    el("div", "val", el("span", n.cli ? "ver" : "dim", n.cli || (online ? "未读取到" : "—")),
      !reason && n.canUpgrade ? pill("可升级到 " + latest, "accent") : null,
      isLatest ? el("span", "tag t-ok", "最新") : null),
    why);

  const running = n.backend === "running";
  const daemonCell = td("桌面后台", "c-daemon",
    el("div", "val",
      running ? el("span", n.daemon ? "ver" : "dim", n.daemon || "版本未确认") : el("span", "dim", online ? "未检测到运行" : "—"),
      running ? pill("运行中", "good") : null),
    n.daemonNote ? el("small", "line t-warn", n.daemonNote) : null);

  const claudeCell = td("Claude Code", "c-claude",
    el("div", "val", n.claude ? el("span", "ver", claudeVersion(n.claude)) : el("span", "dim", online ? "未检测到" : "—")));

  const ops = td("", "c-ops",
    btn("详情", () => openDetails(id), "sm quiet", { "data-fk": id + ":details", "aria-label": name + " 详情" }),
    btn("检测", () => fleetAction("/refresh", { node: id }), "sm", {
      "data-fk": id + ":probe", "aria-label": "检测 " + name, disabled: !!n.busy || S.busy.nodes,
    }),
    btn("升级 CLI", () => openUpgrade(id), "sm accent", {
      "data-fk": id + ":upgrade", "aria-label": "升级 " + name + " 的 Codex CLI",
      "aria-describedby": why ? why.id : "", disabled: !!reason || S.busy.nodes,
    }));

  const tr = el("tr", n.busy ? "is-busy" : "", nodeCell, cliCell, daemonCell, claudeCell,
    stateCell("网关", "c-gw", gatewayInfo(n)), stateCell("MCP", "c-mcp", mcpInfo(n)), ops);
  tr.setAttribute("role", "row");
  return tr;
}

function reasonSummary(list) {
  const counts = new Map();
  for (const n of list) {
    const r = cliReason(n) || "可升级";
    counts.set(r, (counts.get(r) || 0) + 1);
  }
  return [...counts].map(([r, c]) => r + (list.length > 1 ? "（" + c + "）" : "")).join("；");
}

function bulkState() {
  const f = S.fleet;
  if (!f) return { why: "尚未读取节点状态" };
  const list = fleetNodes();
  const upgrading = list.filter(n => n.busy === "upgrade").length;
  const probing = list.filter(n => n.busy === "probe").length;
  if (S.busy.nodes) return { why: "正在提交请求…" };
  if (upgrading) return { why: "正在升级 " + upgrading + " 个节点的 CLI，完成后再试" };
  if (f.checkingRelease) return { why: "正在查询 Codex 官方最新版本…" };
  if (probing) return { why: "正在检测 " + probing + " 个节点，完成后再试" };
  if (f.releaseUnavailable || !VERSION.test(f.latest || "")) {
    return { why: f.releaseUnavailable ? "暂时无法确认 Codex 官方最新版本，请稍后点“检测全部”重试" : "尚未确认 Codex 官方最新版本，请先点“检测全部”" };
  }
  if (releaseStale()) return { why: "官方版本信息已超过 30 分钟，请先点“检测全部”刷新" };
  const ready = list.filter(n => n.canUpgrade);
  if (!ready.length) return { why: "当前无需升级：" + (list.length ? reasonSummary(list) : "没有已登记节点") };
  return { ok: true, nodes: ready, why: ready.length + " 个节点可从当前版本升级到 " + f.latest + "：" + ready.map(n => n.label || n.id).join("、") };
}

function renderFleet() {
  const f = S.fleet;
  if (!f) return;
  const list = fleetNodes();
  const online = list.filter(n => n.link === "online");
  const upgradable = list.filter(n => !cliReason(n));
  $("n-online").textContent = list.length ? online.length + " / " + list.length : "—";
  $("n-online-note").textContent = list.some(n => n.link === "offline") ? list.filter(n => n.link === "offline").length + " 个节点不可达" : "本机进程或 SSH 可达";
  $("n-upgradable").textContent = VERSION.test(f.latest || "") ? String(upgradable.length) : "—";
  $("n-upgradable-note").textContent = list.some(n => n.busy === "upgrade") ? "有节点正在升级" : "只统计 Codex CLI";
  $("n-mcp").textContent = online.length ? online.filter(n => n.mcp === "registered").length + " / " + online.length : "—";
  $("n-latest").textContent = f.latest || "—";
  $("n-release").textContent = f.checkingRelease ? "正在查询官方发布…" :
    f.releaseUnavailable ? "发布信息暂不可查询" :
    isZero(f.latestChecked) ? "尚未查询官方发布" : "官方发布 · 查询于 " + timeText(f.latestChecked);
  const times = list.map(n => n.checked).filter(t => !isZero(t)).sort();
  $("n-updated").textContent = times.length ? "最近检测 " + timeText(times.at(-1)) : "";

  rerender($("n-rows"), () => {
    $("n-rows").replaceChildren(...list.map(fleetRow));
    if (!list.length) {
      const c = el("td", "empty", "节点清单为空。");
      c.colSpan = 7;
      c.setAttribute("role", "cell");
      const r = el("tr", "", c);
      r.setAttribute("role", "row");
      $("n-rows").append(r);
    }
  });

  const b = bulkState();
  $("n-bulk").disabled = !b.ok;
  $("n-bulk-reason").textContent = b.why;
  $("n-bulk-reason").className = "bulk-why" + (b.ok ? " ready" : "");

  const pending = fleetPending();
  $("n-refresh").disabled = S.busy.nodes || pending;
  $("n-refresh").textContent = pending ? "检测中…" : "检测全部";

  if ($("details").open && $("details").dataset.node) fillDetails(nodeById($("details").dataset.node));
}

function drawFleet(data) {
  S.fleet = data;
  showDashboard();
  renderFleet();
  clearTimeout(S.fleetTimer);
  if (fleetPending()) S.fleetTimer = setTimeout(pollFleet, 1500);
}

async function pollFleet() {
  if (!S.key) return;
  clearTimeout(S.fleetTimer);
  const seq = ++S.fleetSeq;
  try {
    const data = await request("/state");
    if (!data || seq < S.fleetShown) return;
    S.fleetShown = seq;
    drawFleet(data);
  } catch (e) {
    notice("读取节点状态失败：" + e.message, "bad");
    if (S.key && fleetPending()) S.fleetTimer = setTimeout(pollFleet, 5000);
  }
}

async function fleetAction(path, body, okMsg = "") {
  if (!S.key || S.busy.nodes) return;
  const epoch = S.epoch;
  S.busy.nodes = true;
  renderFleet();
  try {
    const seq = ++S.fleetSeq;
    const data = await request(path, body);
    if (!data) return;
    if (okMsg) notice(okMsg, "ok"); else clearBadNotice();
    if (seq >= S.fleetShown) { S.fleetShown = seq; S.busy.nodes = false; drawFleet(data); }
  } catch (e) {
    notice(e.message, "bad");
  } finally {
    if (epoch === S.epoch) { S.busy.nodes = false; renderFleet(); }
  }
}

function fillDetails(n) {
  const box = $("detail-content");
  if (!n) { box.replaceChildren(el("dt", "", "状态"), el("dd", "", "节点已不在清单中")); return; }
  $("detail-title").textContent = (n.label || n.id) + " · 节点详情";
  const [gw, , gwHint] = gatewayInfo(n);
  const [mcp, , mcpHint] = mcpInfo(n);
  const lines = [
    ["执行平台", platformName(n.platform)],
    ["连接方式", n.ssh ? "SSH · " + n.ssh + (n.jump ? " · 经跳板 " + n.jump : "") : "Mac 本机进程"],
    ["连接状态", linkState(n)[0]],
    ["最近检测", timeText(n.checked)],
    ["Codex CLI", n.cli || "未读取到"],
    ["CLI 升级", cliReason(n) || "可升级到 " + (S.fleet && S.fleet.latest)],
    ["桌面后台", n.backend === "running" ? "运行中 · " + (n.daemon || "版本未确认") : "未检测到运行"],
    ["后台说明", n.daemonNote || "升级 CLI 不会替换或重启桌面后台"],
    ["Claude Code", n.claude || "未检测到"],
    ["网关检查", gw + (gwHint ? " · " + gwHint : "")],
    ["MCP 协作", mcp + (mcpHint ? " · " + mcpHint : "")],
    ["最近操作", n.action || "无"],
    ["检测错误", n.error || "无"],
  ];
  box.replaceChildren(...lines.flatMap(([k, v]) => [el("dt", "", k), el("dd", "", v)]));
}

function openDetails(id) {
  const d = $("details");
  d.dataset.node = id;
  fillDetails(nodeById(id));
  if (!d.open) d.showModal();
}
$("details").addEventListener("close", () => { delete $("details").dataset.node; });

async function openUpgrade(id) {
  const n = nodeById(id);
  const latest = S.fleet && S.fleet.latest;
  if (!n || cliReason(n) || S.busy.nodes || !VERSION.test(latest || "")) return;
  const ok = await ask({
    title: "升级 Codex CLI",
    intro: (n.label || n.id) + "：Codex CLI " + (n.cli || "?") + " → " + latest,
    notes: [
      "使用官方安装方式，只更新 Codex CLI。不会替换或重启桌面后台，后台中正在进行的任务不受影响。",
      n.daemonNote,
    ],
    ok: "开始升级",
  });
  if (!ok) return;
  const cur = nodeById(id);
  if (!cur || cliReason(cur) || !S.fleet || S.fleet.latest !== latest) {
    notice("节点或版本状态已变化，未提交升级。请查看最新状态后重试。", "warn");
    return;
  }
  fleetAction("/upgrade", { node: id, version: latest }, "已提交 " + (n.label || n.id) + " 的 CLI 升级，完成后会自动复查版本。");
}

async function bulkUpgrade() {
  const b = bulkState();
  if (!b.ok) return;
  const version = S.fleet.latest;
  const daemonNotes = b.nodes.filter(n => n.daemonNote).map(n => (n.label || n.id) + "：" + n.daemonNote);
  const ok = await ask({
    title: "一键升级全部可升级的 Codex CLI",
    intro: "将以下 " + b.nodes.length + " 个节点的 Codex CLI 升级到 " + version + "：",
    items: b.nodes.map(n => [el("strong", "", n.label || n.id), el("span", "muted", (n.cli || "?") + " → " + version)]),
    notes: ["只升级 Codex CLI，使用官方安装方式。不会替换或重启任何节点的桌面后台，后台中正在进行的任务不受影响。", ...daemonNotes],
    ok: "全部升级",
  });
  if (!ok) return;
  const again = bulkState();
  if (!again.ok || !S.fleet || S.fleet.latest !== version) {
    notice("状态已变化，未提交批量升级：" + again.why, "warn");
    return;
  }
  if (S.busy.nodes) return;
  const epoch = S.epoch;
  S.busy.nodes = true;
  renderFleet();
  try {
    const data = await request("/bulk-upgrade", { version });
    if (!data) return;
    notice((data.message || "已提交 CLI 升级") + "。完成后会自动复查版本；桌面后台保持不变。", "ok");
  } catch (e) {
    notice("批量升级未提交：" + e.message, "bad");
  } finally {
    if (epoch === S.epoch) {
      S.busy.nodes = false;
      renderFleet();
      pollFleet();
    }
  }
}

/* ======================= 视图切换 ======================= */

function setView(v, load = true) {
  S.view = v;
  for (const b of document.querySelectorAll("[data-view]")) {
    const on = b.dataset.view === v;
    b.setAttribute("aria-selected", on ? "true" : "false");
    b.tabIndex = on ? 0 : -1;
  }
  $("view-nodes").hidden = v !== "nodes";
  $("view-models").hidden = v !== "models";
  if (!load || !S.key) return;
  // 切换时读取一次轻量快照（不会触发节点探测）；正在加载或轮询时不重复请求。
  if (v === "models") {
    if (!S.modelsRequested) openModels();
    else if (!S.busy.models && !modelsPending()) fetchModels();
  } else if (S.fleet && !S.busy.nodes && !fleetPending()) {
    pollFleet();
  }
}

/* ======================= 模型配置：数据 ======================= */

const mNodes = () => (S.models && S.models.nodes) || [];
const mNode = id => mNodes().find(n => n.id === id);
const mGateway = () => (S.models && S.models.gateway) || {};
const gwIds = () => (mGateway().models || []).map(m => m.id);
const scanned = n => !isZero(n.checked);
const catalogOf = n => n.catalog || [];

function sourceNode() {
  return mNodes().find(n => n.source === true) || mNode(S.models && S.models.source);
}

function modelsPending() {
  return !!S.models && (!!S.models.checking || mNodes().some(n => n.busy));
}

function gatewayFresh() {
  const g = mGateway();
  return !!g.reachable && ageMs(g.checked) < MODEL_FRESH_MS;
}

// 与 models.go sharedGateway 相同：完全一致，或 Mac 节点用 127.0.0.1/localhost + 同端口。
function gatewayMatch(n) {
  const url = mGateway().url || "";
  if (!scanned(n)) return ["尚未读取", "neutral", null];
  if (!n.gateway) return ["未读取到网关地址", "warn", false];
  if (!url) return ["网关地址待确认", "neutral", null];
  if (n.gateway === url) return ["指向同一网关", "good", true];
  const port = (url.match(/:(\d+)\/v1$/) || [])[1];
  if (n.platform === "mac" && port &&
      (n.gateway === "http://127.0.0.1:" + port + "/v1" || n.gateway === "http://localhost:" + port + "/v1")) {
    return ["指向同一网关", "good", true];
  }
  return ["指向其他地址", "down", false];
}

function catalogCompare(n) {
  if (!scanned(n)) return ["尚未读取", "neutral"];
  if (!catalogOf(n).length) return ["未读取到目录", "warn"];
  if (n.source === true) return ["目录来源", "accent"];
  const s = sourceNode();
  if (!s || !catalogOf(s).length) return ["来源目录未知", "neutral"];
  if (s.catalogSHA && n.catalogSHA && s.catalogSHA === n.catalogSHA) return ["与 Mac 一致", "good"];
  const d = nameDiff(catalogOf(s), catalogOf(n));
  if (!d.missing.length && !d.extra.length) return ["名称一致 · 文件不同", "warn"];
  return ["与 Mac 不同 · 缺 " + d.missing.length + " · 多 " + d.extra.length, "warn"];
}

function nameDiff(from, to) {
  const f = new Set(from), t = new Set(to);
  return { missing: from.filter(m => !t.has(m)), extra: to.filter(m => !f.has(m)) };
}

function cardState(n) {
  if (n.busy === "apply") return ["正在应用", "working"];
  if (n.busy) return ["扫描中", "working"];
  if (!scanned(n)) return ["尚未扫描", "neutral"];
  if (n.error) return ["读取失败", "down"];
  if (ageMs(n.checked) > MODEL_FRESH_MS) return ["需重新扫描", "warn"];
  return ["已读取", "good"];
}

/* ======================= 模型配置：网关 ======================= */

function renderGatewayBar() {
  const g = mGateway();
  const checking = !!(S.models && S.models.checking);
  const count = (g.models || []).length;
  let text = "未检测", tone = "neutral";
  if (g.reachable) { text = gatewayFresh() ? "可达" : "可达 · 已过时"; tone = gatewayFresh() ? "good" : "warn"; }
  else if (g.error) { text = "不可达"; tone = "down"; }
  else if (checking) { text = "检测中"; tone = "working"; }
  const p = $("m-gw-pill");
  p.textContent = text;
  p.className = "pill " + tone;
  let detail;
  if (g.reachable) {
    detail = (g.url || "") + " · " + count + " 个模型 · 检测于 " + timeText(g.checked);
    if (!gatewayFresh()) detail += " · 已超过 20 分钟，预览前请重新扫描";
  } else if (g.error) {
    detail = g.error + (g.url ? " · " + g.url : "") + (isZero(g.checked) ? "" : " · " + timeText(g.checked));
  } else {
    detail = "尚未检测。重新扫描会读取 Mac 网关的实时模型列表和各节点的 Codex 配置。";
  }
  if (checking) detail += " · 正在重新检测…";
  $("m-gw-detail").textContent = detail;

  const list = mNodes();
  const times = list.map(n => n.checked).filter(t => !isZero(t)).sort();
  $("m-updated").textContent = times.length ? "最近扫描 " + timeText(times.at(-1)) : "";
  const pending = modelsPending();
  $("m-refresh").disabled = !!S.busy.models || pending;
  $("m-refresh").textContent = pending ? "扫描中…" : "重新扫描";
}

function renderModelStats() {
  const list = mNodes();
  const g = mGateway();
  $("m-s-gw").textContent = g.reachable ? String((g.models || []).length) : "—";
  $("m-s-gw-note").textContent = g.reachable ? "Mac 网关 /v1/models" : g.error ? "网关不可达" : "尚未检测";
  const done = list.filter(scanned);
  const failed = list.filter(n => scanned(n) && n.error).length;
  const busy = list.filter(n => n.busy).length;
  $("m-s-scanned").textContent = list.length ? done.length + " / " + list.length : "—";
  $("m-s-scanned-note").textContent = busy ? "正在扫描 " + busy + " 个节点…" : failed ? failed + " 个节点读取失败" : "读取各节点本地 Codex 配置";
  const src = sourceNode();
  const others = list.filter(n => n.source !== true);
  if (src && catalogOf(src).length && src.catalogSHA) {
    $("m-s-catalog").textContent = others.filter(n => n.catalogSHA === src.catalogSHA).length + " / " + others.length;
    $("m-s-catalog-note").textContent = "以 Mac 本机目录为准，不含 Mac";
  } else {
    $("m-s-catalog").textContent = "—";
    $("m-s-catalog-note").textContent = src ? "Mac 本机目录尚未读取" : "清单中没有 Mac 本机节点";
  }
  const known = done.map(gatewayMatch).filter(x => x[2] !== null);
  $("m-s-gateway").textContent = known.length ? known.filter(x => x[2]).length + " / " + known.length : "—";
  $("m-s-gateway-note").textContent = mGateway().url ? "Codex base_url 指向 Mac 网关" : "网关地址待首次检测";
}

function renderGatewayList() {
  const box = $("m-gw-list");
  const g = mGateway();
  const all = g.models || [];
  const src = sourceNode();
  const srcSet = new Set(src ? catalogOf(src) : []);
  const defaults = new Map();
  for (const n of mNodes()) if (n.defaultModel) defaults.set(n.defaultModel, (defaults.get(n.defaultModel) || 0) + 1);

  rerender(box, () => {
    box.replaceChildren();
    if (!all.length) {
      $("m-gw-count").textContent = "";
      box.append(el("p", "empty", g.error ? "网关暂不可用：" + g.error : isZero(g.checked) ? "尚未读取网关模型列表。" : "网关当前没有返回模型。"));
      return;
    }
    const q = S.query.trim().toLowerCase();
    const groups = new Map();
    let shown = 0;
    for (const m of all) {
      const id = String(m.id), provider = m.provider || "未标注";
      if (q && !id.toLowerCase().includes(q) && !provider.toLowerCase().includes(q)) continue;
      if (S.filter === "catalog" && !srcSet.has(id)) continue;
      if (S.filter === "gateway-only" && srcSet.has(id)) continue;
      if (S.filter === "default" && !defaults.has(id)) continue;
      if (!groups.has(provider)) groups.set(provider, []);
      groups.get(provider).push(id);
      shown++;
    }
    $("m-gw-count").textContent = shown === all.length ? "共 " + all.length + " 个模型" : "显示 " + shown + " / " + all.length + " 个模型";
    if (!shown) { box.append(el("p", "empty", "没有匹配的模型。")); return; }
    for (const provider of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
      const ids = groups.get(provider).sort((a, b) => a.localeCompare(b));
      const ul = el("ul");
      for (const id of ids) {
        const d = defaults.get(id);
        ul.append(el("li", "", el("code", "", id),
          srcSet.has(id) ? el("span", "tag t-cat", "Mac 目录") : null,
          d ? el("span", "tag t-def", d + " 个默认") : null));
      }
      box.append(el("section", "gw-group", el("h3", "", el("span", "", provider), el("span", "", String(ids.length))), ul));
    }
  });
}

/* ======================= 模型配置：节点卡片 ======================= */

function facet(label, ...value) {
  return [el("dt", "", label), el("dd", "", ...value)];
}

function cpaFacet(n) {
  if (!scanned(n)) return el("span", "dim", "尚未读取");
  const cfgs = n.configs || [];
  const listen = el("small", "line", n.cpaListening ? "本机 8317 端口有 CLIProxyAPI 响应" : "本机 8317 端口没有 CLIProxyAPI 响应");
  if (!cfgs.length) return el("div", "", el("span", "dim", "未发现 CLIProxyAPI 配置文件"), listen);
  const ul = el("ul", "cfg");
  for (const c of cfgs) {
    ul.append(el("li", "",
      el("span", "path", c.path || "位置未知"),
      el("small", "", (c.kind || "配置文件") + " · 声明了 " + (c.models || []).length + " 个模型别名"),
      c.note ? el("small", "note", c.note) : null));
  }
  return el("div", "", el("span", "", cfgs.length + " 个配置文件"), listen, ul);
}

function cardIssues(n) {
  const out = [];
  if (n.error) out.push([n.error, "down"]);
  if (!scanned(n)) return out;
  const same = gatewayMatch(n)[2];
  if (same === false) {
    out.push([n.gateway ? "Codex 指向的不是这个 Mac 网关，模型配置调整会被阻止" : "Codex 配置中没有可识别的网关地址", "down"]);
  }
  const cat = catalogOf(n);
  const gw = new Set(gwIds());
  if (n.defaultModel) {
    if (cat.length && !cat.includes(n.defaultModel)) out.push(["默认模型不在本节点的本地目录中", "warn"]);
    if (mGateway().reachable && !gw.has(n.defaultModel)) out.push(["默认模型当前不在 Mac 网关的实时列表中", "warn"]);
  } else if (!n.error) out.push(["Codex 配置中没有默认模型", "warn"]);
  if (ageMs(n.checked) > MODEL_FRESH_MS && !n.busy) out.push(["扫描已超过 20 分钟，预览前需重新扫描", "info"]);
  if (mGateway().reachable && cat.length) {
    const miss = cat.filter(m => !gw.has(m)).length;
    if (miss) out.push([miss + " 个目录模型名称当前不在网关列表中", "info"]);
  }
  return out;
}

function cardDetails(n) {
  const cat = catalogOf(n);
  const cfgs = (n.configs || []).filter(c => (c.models || []).length);
  if (!scanned(n) || (!cat.length && !cfgs.length)) return null;
  const d = el("details", "names", el("summary", "", "查看模型名称"));
  d.dataset.dk = n.id + ":names";
  d.querySelector("summary").dataset.fk = n.id + ":names";
  if (cat.length) {
    d.append(el("p", "sub", "本地模型目录 · " + cat.length + " 个" + (n.catalogSHA ? " · 指纹 " + String(n.catalogSHA).slice(0, 10) : "")), chipList(cat));
    const s = sourceNode();
    if (s && s.id !== n.id && catalogOf(s).length && s.catalogSHA !== n.catalogSHA) {
      const df = nameDiff(catalogOf(s), cat);
      if (df.missing.length) d.append(el("p", "sub", "Mac 目录有、本节点缺少"), chipList(df.missing, "add"));
      if (df.extra.length) d.append(el("p", "sub", "本节点有、Mac 目录没有"), chipList(df.extra, "rm"));
    }
    if (mGateway().reachable) {
      const gw = new Set(gwIds());
      const miss = cat.filter(m => !gw.has(m));
      if (miss.length) d.append(el("p", "sub", "目录中有、网关当前未提供"), chipList(miss));
    }
  }
  for (const c of cfgs) d.append(el("p", "sub", "CLIProxyAPI 声明的别名 · " + (c.path || "位置未知")), chipList(c.models));
  return d;
}

function renderCard(n) {
  const name = n.label || n.id;
  const isSrc = n.source === true;
  const cat = catalogOf(n);
  const [gtext, gtone] = gatewayMatch(n);
  const dl = el("dl", "facets",
    ...facet("读取方式", el("span", "", via(n))),
    ...facet("默认模型", scanned(n) ? (n.defaultModel ? el("code", "strong-code", n.defaultModel) : el("span", "dim", "未设置")) : el("span", "dim", "尚未读取")),
    ...facet("本地目录", scanned(n) ? el("span", "", cat.length + " 个模型") : null, pill(...catalogCompare(n)),
      n.catalogPath ? el("small", "path block", n.catalogPath) : null),
    ...facet("网关", pill(gtext, gtone), n.gateway ? el("small", "path block", n.gateway) : null),
    ...facet("CLIProxyAPI", cpaFacet(n)));

  const issues = cardIssues(n);
  const actionCls = n.action ? (n.action.startsWith("未应用") ? "t-bad" : n.action.startsWith("已更新") ? "t-good" : "") : "";
  return el("article", "ncard" + (n.busy ? " is-busy" : "") + (isSrc ? " is-source" : ""),
    el("header", "ncard-head",
      el("div", "", el("h3", "", name), el("p", "meta", platformName(n.platform) + (isSrc ? " · Mac 本机" : ""))),
      pill(...cardState(n))),
    dl,
    issues.length ? el("ul", "issues", ...issues.map(([t, c]) => el("li", c, t))) : null,
    cardDetails(n),
    el("footer", "ncard-foot",
      el("div", "",
        el("small", "", scanned(n) ? "扫描于 " + timeText(n.checked) : "尚未扫描"),
        n.action ? el("small", "line " + actionCls, n.action) : null),
      btn("重新扫描", () => modelRefresh(n.id), "sm", {
        "data-fk": n.id + ":scan", "aria-label": "重新扫描 " + name, disabled: !!n.busy || !!S.busy.models,
      })));
}

function renderCards() {
  const box = $("m-cards");
  rerender(box, () => {
    box.replaceChildren(...mNodes().map(renderCard));
    if (!mNodes().length) box.append(el("p", "empty", "节点清单为空。"));
  });
}

/* ======================= 模型配置：变更表单 ======================= */

function mode() {
  const r = document.querySelector('input[name="m-mode"]:checked');
  return r ? r.value : "catalog";
}

function targetLocked(n) {
  return mode() === "catalog" && n.source === true ? "目录来源，不能作为目标" : "";
}

// 仅作提示，复刻 models.go preview 的阻止条件；最终以后端预览结果为准。
function predictBlock(n) {
  if (n.busy) return n.busy === "apply" ? "正在应用，完成后再预览" : "正在扫描，完成后再预览";
  if (!scanned(n) || n.error || !catalogOf(n).length || ageMs(n.checked) > MODEL_FRESH_MS) return "需先重新扫描该节点";
  if (gatewayMatch(n)[2] === false) return "Codex 未指向同一 Mac 网关";
  if (mode() === "catalog") {
    const s = sourceNode();
    if (s && catalogOf(s).length && !catalogOf(s).includes(n.defaultModel || "")) return "Mac 目录不含此节点当前的默认模型";
  } else {
    const m = $("m-model").value;
    if (m && !catalogOf(n).includes(m)) return "本地目录不含所选模型";
  }
  return "";
}

function renderTargets() {
  const box = $("m-targets");
  const list = mNodes();
  for (const id of [...S.selected]) if (!mNode(id)) S.selected.delete(id);
  rerender(box, () => {
    box.replaceChildren();
    for (const n of list) {
      const locked = targetLocked(n);
      if (locked) S.selected.delete(n.id);
      const input = el("input");
      input.type = "checkbox";
      input.checked = S.selected.has(n.id);
      input.disabled = !!locked;
      input.dataset.fk = "t-" + n.id + ":check";
      input.addEventListener("change", () => {
        if (input.checked) S.selected.add(n.id); else S.selected.delete(n.id);
        formChanged("目标节点已变化，之前的预览已作废。");
      });
      const sub = scanned(n)
        ? platformName(n.platform) + " · 默认 " + (n.defaultModel || "未设置") + " · 目录 " + catalogOf(n).length + " 个"
        : platformName(n.platform) + " · 尚未扫描";
      const warn = locked ? "" : predictBlock(n);
      box.append(el("label", "target" + (locked ? " off" : ""), input,
        el("span", "", el("strong", "", n.label || n.id), el("small", "", locked || sub),
          warn ? el("small", "t-warn", "预计会被阻止：" + warn) : null)));
    }
    if (!list.length) box.append(el("p", "empty", "暂无节点。"));
  });
}

function renderModelPick() {
  const isDefault = mode() === "default";
  $("m-pick").hidden = !isDefault;
  if (!isDefault) return;
  const sel = $("m-model");
  const targets = mNodes().filter(n => S.selected.has(n.id));
  const gw = gwIds();
  const full = [], partial = [];
  if (targets.length) {
    for (const id of gw) {
      const c = targets.filter(n => catalogOf(n).includes(id)).length;
      if (c === targets.length) full.push([id, c]); else if (c) partial.push([id, c]);
    }
  }
  const sig = JSON.stringify([targets.length, full, partial]);
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    const ph = el("option", "", !gw.length ? "Mac 网关模型列表不可用" : !targets.length ? "先选择目标节点" :
      full.length || partial.length ? "选择模型…" : "所选节点的本地目录与网关没有共同模型");
    ph.value = "";
    const groups = [];
    const mk = (label, rows) => {
      if (!rows.length) return;
      const g = el("optgroup");
      g.label = label;
      for (const [id, c] of rows) {
        const o = el("option", "", id + (c < targets.length ? " · " + c + "/" + targets.length + " 个目标" : ""));
        o.value = id;
        g.append(o);
      }
      groups.push(g);
    };
    mk("所有目标的本地目录都包含", full);
    mk("部分目标包含（其余会被阻止）", partial);
    sel.replaceChildren(ph, ...groups);
  }
  const allowed = new Set([...full, ...partial].map(x => x[0]));
  sel.value = allowed.has(S.pickedModel) ? S.pickedModel : "";
  const chosen = sel.value;
  const hint = $("m-model-hint");
  const counts = new Map([...full, ...partial]);
  if (!targets.length) hint.textContent = "候选列表按所选节点的本地目录筛选。";
  else if (chosen && counts.get(chosen) < targets.length) hint.textContent = "有 " + (targets.length - counts.get(chosen)) + " 个目标的本地目录不含此模型，预览中会被阻止。";
  else if (chosen && targets.every(n => n.defaultModel === chosen)) hint.textContent = "所选节点的默认模型已经是它，预览会显示无需变更。";
  else hint.textContent = "只列出 Mac 网关实时提供、且在目标节点本地目录中的模型。";
}

function previewBlock() {
  if (!S.models) return "尚未读取模型配置";
  if (S.busy.models === "preview") return "正在生成预览…";
  if (S.busy.models === "apply") return "正在提交应用…";
  if (S.busy.models) return "正在处理请求…";
  const g = mGateway();
  if (!g.reachable) return S.models.checking ? "正在检测 Mac 网关…" : "Mac 网关当前不可达，无法预览。请先重新扫描。";
  if (!gatewayFresh()) return "网关检测已超过 20 分钟，请先重新扫描";
  if (mode() === "catalog") {
    const s = sourceNode();
    if (!s) return "节点清单中没有 Mac 本机节点，无法作为目录来源";
    if (s.busy) return "Mac 本机正在扫描，完成后再预览";
    if (s.error || !catalogOf(s).length) return "Mac 本机的模型目录不可用，请先重新扫描 Mac";
    if (gatewayMatch(s)[2] === false) return "Mac 本机的 Codex 没有指向此网关";
  }
  if (!S.selected.size) return "请选择至少一个目标节点";
  if (mode() === "default" && !$("m-model").value) return "请选择要设为默认的模型";
  return "";
}

function renderModelControls() {
  const why = previewBlock();
  $("m-preview").disabled = !!why;
  $("m-preview").textContent = S.busy.models === "preview" ? "正在预览…" : "预览变更";
  $("m-preview-why").textContent = why || "将为 " + S.selected.size + " 个节点生成预览；预览不会修改任何文件。";
  $("m-all").disabled = !mNodes().some(n => !targetLocked(n) && !S.selected.has(n.id));
  $("m-none").disabled = !S.selected.size;
  renderPlanState();
}

function formChanged(msg) {
  S.formRev++;
  if (S.plan) {
    discardPlan();
    flash(msg, "warn");
  }
  renderTargets();
  renderModelPick();
  renderModelControls();
}

/* ======================= 模型配置：预览与应用 ======================= */

function planExpired(p = S.plan) {
  if (!p || isZero(p.expires)) return false;
  const t = Date.parse(p.expires);
  return !Number.isNaN(t) && t <= Date.now();
}

const applicable = (p = S.plan) => ((p && p.targets) || []).filter(t => t.changed && !t.blocked);

function planSignature(p = S.plan) {
  if (!p) return "";
  const ids = (p.targets || []).map(t => t.id);
  if (p.mode === "catalog" && p.source) ids.push(p.source);
  return ids.map(id => {
    const n = mNode(id);
    return id + "=" + (n ? [n.error || "", n.catalogSHA || "", n.configSHA || "", n.gateway || "", n.defaultModel || ""].join("|") : "-");
  }).join(";");
}

function planBlock() {
  const p = S.plan;
  if (!p) return "没有可应用的预览";
  if (S.planError) return S.planError;
  if (planExpired()) return "预览已过期（有效期 5 分钟），请重新预览";
  if (S.planSig && S.planSig !== planSignature()) return "预览之后节点配置已变化，请重新预览";
  if (applicable().some(t => { const n = mNode(t.id); return n && n.busy; })) return "有目标节点正在扫描或应用，完成后再确认";
  if (S.busy.models) return "正在处理其他请求…";
  if (!applicable().length) return "没有需要更新且未被阻止的节点，无需应用";
  return "";
}

function planNeedsRedo() {
  return !!S.plan && (!!S.planError || planExpired() || (!!S.planSig && S.planSig !== planSignature()));
}

function discardPlan() {
  clearTimeout(S.planTimer);
  S.plan = null;
  S.planSig = "";
  S.planError = "";
  renderPlan();
}

function targetStatus(t) {
  if (t.blocked) return ["已阻止", "down"];
  if (t.changed) return ["将更新", "accent"];
  return ["无需变更", "good"];
}

function planItem(p, t) {
  const isCatalog = p.mode === "catalog";
  const body = el("div", "plan-body");
  if (t.blocked) {
    body.append(el("p", "row t-bad", "不会修改：" + t.blocked));
  } else if (isCatalog) {
    const added = t.added || [], removed = t.removed || [];
    if (t.changed) {
      if (added.length || removed.length) {
        body.append(el("p", "row", "新增 " + added.length + " 个、移除 " + removed.length + " 个模型名称"));
        if (added.length) body.append(chipList(added, "add", 24));
        if (removed.length) body.append(chipList(removed, "rm", 24));
      } else {
        body.append(el("p", "row", "模型名称一致，但目录文件内容（模型元数据）不同，将以 Mac 版本覆盖。"));
      }
    } else {
      body.append(el("p", "row", "目录文件已与 Mac 完全一致，不会改写。"));
    }
  } else {
    body.append(el("p", "row", el("span", "", "默认模型"), el("code", "", t.current || "未设置"),
      el("span", "arrow", t.changed ? "→" : "="), el("code", "", p.model || "—")));
    if (!t.changed) body.append(el("p", "row", "已经是这个默认模型，不会改写。"));
  }
  if (t.file && t.changed && !t.blocked) body.append(el("p", "row", el("span", "", "写入"), el("span", "path", t.file)));
  return el("li", "", el("div", "plan-who", el("strong", "", t.label || t.id), pill(...targetStatus(t))), body);
}

function renderPlan() {
  const p = S.plan;
  const box = $("m-plan");
  clearTimeout(S.planTimer);
  if (!p) {
    box.hidden = true;
    $("m-plan-list").replaceChildren();
    $("m-plan-counts").replaceChildren();
    return;
  }
  const targets = p.targets || [];
  $("m-plan-title").textContent = p.mode === "catalog" ? "预览 · 统一模型目录（来源：Mac 本机）" : "预览 · 设置默认模型为 " + (p.model || "");
  const changed = targets.filter(t => t.changed && !t.blocked).length;
  const blocked = targets.filter(t => t.blocked).length;
  const same = targets.length - changed - blocked;
  $("m-plan-counts").replaceChildren(
    pill("将更新 " + changed, changed ? "accent" : "neutral"),
    pill("无需变更 " + same, "neutral"),
    pill("已阻止 " + blocked, blocked ? "down" : "neutral"));
  const order = t => (t.changed && !t.blocked ? 0 : t.blocked ? 1 : 2);
  $("m-plan-list").replaceChildren(...[...targets].sort((a, b) => order(a) - order(b)).map(t => planItem(p, t)));
  box.hidden = false;
  renderPlanState();
  const exp = Date.parse(p.expires);
  if (!Number.isNaN(exp) && exp > Date.now()) {
    S.planTimer = setTimeout(() => { renderPlanState(); renderModelControls(); }, Math.min(exp - Date.now() + 50, 2 ** 31 - 1));
  }
}

function renderPlanState() {
  const p = S.plan;
  if (!p) return;
  const why = planBlock();
  const n = applicable().length;
  const apply = $("m-apply");
  apply.disabled = !!why;
  apply.textContent = S.busy.models === "apply" ? "正在提交…" : n ? "确认应用到 " + n + " 个节点…" : "没有可应用的变更";
  const w = $("m-plan-why");
  w.textContent = why || "核对无误后点击确认，还会再次弹出确认对话框。尚未做任何修改。";
  w.className = "fine" + (why && planNeedsRedo() ? " t-bad" : "");
  $("m-repreview").hidden = !planNeedsRedo();
  $("m-repreview").disabled = !!S.busy.models;
  const exp = Date.parse(p.expires);
  let meta = (p.targets || []).length + " 个目标";
  if (!Number.isNaN(exp)) meta += planExpired() ? " · 预览已过期" : " · 有效至 " + fmtClock.format(new Date(exp));
  $("m-plan-meta").textContent = meta;
}

async function doPreview(reuse) {
  if (previewBlock() && !reuse) return;
  let body;
  if (reuse && S.plan) {
    body = { mode: S.plan.mode, nodes: (S.plan.targets || []).map(t => t.id) };
    if (S.plan.mode === "default") body.model = S.plan.model;
  } else {
    body = { mode: mode(), nodes: mNodes().filter(n => S.selected.has(n.id)).map(n => n.id) };
    if (body.mode === "default") body.model = $("m-model").value;
  }
  if (!body.nodes.length || S.busy.models) return;
  if (JSON.stringify(body).length > BODY_LIMIT) {
    flash("所选节点过多：请求超过管理接口 1 KB 的上限，请分批预览。", "bad");
    return;
  }
  const rev = S.formRev, epoch = S.epoch;
  S.busy.models = "preview";
  discardPlan();
  flash("");
  renderModelControls();
  let got = null;
  try {
    const data = await request("/models/preview", body);
    if (!data || epoch !== S.epoch) return;
    if (rev !== S.formRev) { flash("预览期间选择已经变化，结果已丢弃，请重新预览。", "warn"); return; }
    if (typeof data.plan !== "string" || !data.plan || !Array.isArray(data.targets)) throw new Error("预览响应格式无法识别");
    got = data;
  } catch (e) {
    if (epoch === S.epoch) flash("预览失败：" + e.message, "bad");
  } finally {
    if (epoch === S.epoch) S.busy.models = false;
  }
  if (epoch !== S.epoch) return;
  if (got) {
    S.plan = got;
    S.planError = "";
    S.applied = null;
    renderResult();
    renderPlan();
    // 读取一次最新状态作为基线：之后若目标配置指纹变化，就提示重新预览而不是让后端拒绝。
    await fetchModels();
    if (S.plan === got) { S.planSig = planSignature(got); renderPlanState(); }
    const blocked = got.targets.filter(t => t.blocked).length;
    flash("预览完成：" + applicable(got).length + " 个节点将更新" + (blocked ? "，" + blocked + " 个被阻止" : "") + "。尚未做任何修改。", "");
  }
  renderModelControls();
  if (got && !$("m-plan").hidden) reveal($("m-plan"));
}

async function doApply() {
  if (planBlock()) return;
  const p = S.plan;
  const targets = applicable(p);
  const others = (p.targets || []).length - targets.length;
  const ok = await ask({
    title: p.mode === "catalog" ? "确认统一模型目录" : "确认设置默认模型",
    intro: p.mode === "catalog"
      ? "将以 Mac 本机当前的 Codex 模型目录覆盖以下 " + targets.length + " 个节点的本地目录文件："
      : "将以下 " + targets.length + " 个节点的 Codex 默认模型设为 " + p.model + "：",
    items: targets.map(t => [el("strong", "", t.label || t.id), el("span", "muted", p.mode === "catalog"
      ? ((t.added || []).length || (t.removed || []).length ? "新增 " + (t.added || []).length + " · 移除 " + (t.removed || []).length : "更新目录元数据")
      : (t.current || "未设置") + " → " + p.model)]),
    notes: [
      "只改写这些节点本地的 Codex 配置文件，写入前自动备份。不修改 CPA 上游配置或凭据，也不重启任何服务。",
      others ? "另有 " + others + " 个节点无需变更或已被阻止，不会被修改。" : "",
      "已经打开的 Codex 会话需要新开会话才会读取新配置。",
    ],
    ok: "应用变更",
  });
  if (!ok || S.plan !== p) return;
  const why = planBlock();
  if (why) { renderPlanState(); flash("未应用：" + why, "warn"); return; }
  const epoch = S.epoch;
  S.busy.models = "apply";
  renderModelControls();
  let done = false;
  try {
    const data = await request("/models/apply", { plan: p.plan });
    if (!data || epoch !== S.epoch) return;
    done = true;
    S.applied = {
      ids: targets.map(t => t.id), labels: new Map(targets.map(t => [t.id, t.label || t.id])),
      mode: p.mode, model: p.model, message: data.message || "",
    };
    flash((data.message || "已提交") + "。正在等待节点写入并重新读取配置。", "ok");
  } catch (e) {
    if (epoch === S.epoch && S.plan === p) S.planError = "应用被拒绝：" + e.message;
  } finally {
    if (epoch === S.epoch) S.busy.models = false;
  }
  if (epoch !== S.epoch) return;
  if (done) discardPlan(); else renderPlan();
  renderResult();
  renderModelControls();
  await fetchModels();
  if (done) reveal($("m-result"));
}

function resultOf(id) {
  const n = mNode(id);
  if (!n) return ["已不在清单", "neutral", "", null];
  if (n.busy) return [n.busy === "apply" ? "正在写入" : "正在复查", "working", "", n];
  const a = n.action || "";
  if (a.startsWith("已更新")) return ["已更新", "good", a, n];
  if (a.startsWith("未应用")) return ["未应用", "down", a, n];
  return ["等待结果", "neutral", a, n];
}

function renderResult() {
  const a = S.applied;
  const box = $("m-result");
  if (!a) { box.hidden = true; $("m-result-list").replaceChildren(); return; }
  let finished = 0;
  const items = a.ids.map(id => {
    const [st, tone, text, n] = resultOf(id);
    if (tone !== "working") finished++;
    const body = el("div", "plan-body", text ? el("p", "row" + (tone === "down" ? " t-bad" : ""), text) : null);
    if (n && !n.busy) {
      if (a.mode === "default") body.append(el("p", "row", el("span", "", "当前默认模型"), el("code", "", n.defaultModel || "未设置")));
      else body.append(el("p", "row", el("span", "", "本地目录"), pill(...catalogCompare(n))));
      if (n.error) body.append(el("p", "row t-bad", "复查时：" + n.error));
    }
    return el("li", "", el("div", "plan-who", el("strong", "", (n && n.label) || a.labels.get(id) || id), pill(st, tone)), body);
  });
  $("m-result-list").replaceChildren(...items);
  const total = a.ids.length;
  $("m-progress").max = total || 1;
  $("m-progress").value = finished;
  $("m-result-meta").textContent = (a.mode === "catalog" ? "统一模型目录" : "设置默认模型 · " + (a.model || "")) +
    " · " + finished + "/" + total + (finished === total ? " 已结束" : " 进行中");
  box.hidden = false;
}

/* ======================= 模型配置：加载 ======================= */

function renderModelsAll() {
  if (!S.models) return;
  renderGatewayBar();
  renderModelStats();
  renderGatewayList();
  renderCards();
  renderTargets();
  renderModelPick();
  renderModelControls();
  renderResult();
}

function drawModels(data) {
  S.models = data;
  renderModelsAll();
  clearTimeout(S.modelTimer);
  if (modelsPending()) S.modelTimer = setTimeout(fetchModels, 1500);
}

async function fetchModels() {
  if (!S.key) return null;
  clearTimeout(S.modelTimer);
  const seq = ++S.modelSeq;
  try {
    const d = await request("/models/state");
    if (!d) return null;
    if (seq >= S.modelShown) { S.modelShown = seq; drawModels(d); }
    return d;
  } catch (e) {
    notice("读取模型配置失败：" + e.message, "bad");
    if (S.key && modelsPending()) S.modelTimer = setTimeout(fetchModels, 5000);
    return null;
  }
}

async function modelRefresh(nodeId = "") {
  if (!S.key || S.busy.models) return;
  const epoch = S.epoch;
  S.busy.models = "refresh";
  if (S.models) renderModelsAll();
  try {
    const seq = ++S.modelSeq;
    const d = await request("/models/refresh", { node: nodeId });
    if (d && seq >= S.modelShown) { S.modelShown = seq; S.busy.models = false; drawModels(d); }
  } catch (e) {
    notice("扫描请求失败：" + e.message, "bad");
  } finally {
    if (epoch === S.epoch) { S.busy.models = false; renderModelsAll(); renderGatewayBar(); }
  }
}

async function openModels() {
  if (!S.key || S.modelsRequested) return;
  S.modelsRequested = true;
  const d = await fetchModels();
  if (!d) { S.modelsRequested = false; return; }
  const untouched = isZero(d.gateway && d.gateway.checked) && (d.nodes || []).every(n => isZero(n.checked) && !n.busy);
  if (!d.checking && untouched) modelRefresh("");
}

/* ======================= 事件 ======================= */

$("unlock").addEventListener("submit", e => {
  e.preventDefault();
  if (!samePanel || S.connecting) return;
  const secret = $("key").value.trim();
  if (!secret) { gateStatus("请输入 CPA 管理密钥。", "warn"); $("key").focus(); return; }
  $("key").value = "";
  connect(secret, "manual", credsAvailable && $("remember").checked);
});
$("use-saved").addEventListener("click", () => useSaved(false));
$("forget").addEventListener("click", forgetKey);
$("forget-top").addEventListener("click", forgetKey);
$("lock").addEventListener("click", () => lock("已锁定，本页内存中的管理密钥已清除。", "ok", true));
$("n-refresh").addEventListener("click", () => fleetAction("/refresh", { node: "" }));
$("n-bulk").addEventListener("click", bulkUpgrade);
$("m-refresh").addEventListener("click", () => modelRefresh(""));

const tabs = [...document.querySelectorAll("[data-view]")];
for (const t of tabs) {
  t.addEventListener("click", () => setView(t.dataset.view));
  t.addEventListener("keydown", e => {
    const i = tabs.indexOf(t);
    const next = e.key === "ArrowRight" ? tabs[(i + 1) % tabs.length] :
      e.key === "ArrowLeft" ? tabs[(i + tabs.length - 1) % tabs.length] :
      e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[tabs.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    setView(next.dataset.view);
    next.focus();
  });
}

$("m-search").addEventListener("input", e => { S.query = e.target.value; renderGatewayList(); });
$("m-filter").addEventListener("change", e => { S.filter = e.target.value; renderGatewayList(); });
for (const r of document.querySelectorAll('input[name="m-mode"]')) {
  r.addEventListener("change", () => formChanged("操作类型已变化，之前的预览已作废。"));
}
$("m-model").addEventListener("change", e => {
  S.pickedModel = e.target.value;
  formChanged("默认模型已变化，之前的预览已作废。");
});
$("m-all").addEventListener("click", () => {
  for (const n of mNodes()) if (!targetLocked(n)) S.selected.add(n.id);
  formChanged("目标节点已变化，之前的预览已作废。");
});
$("m-none").addEventListener("click", () => {
  S.selected.clear();
  formChanged("目标节点已变化，之前的预览已作废。");
});
$("m-preview").addEventListener("click", () => doPreview(false));
$("m-repreview").addEventListener("click", () => doPreview(true));
$("m-apply").addEventListener("click", doApply);
$("m-discard").addEventListener("click", () => {
  discardPlan();
  flash("已放弃预览，没有做任何修改。");
  renderModelControls();
});
$("m-result-close").addEventListener("click", () => { S.applied = null; renderResult(); });

/* ======================= 启动 ======================= */

renderCredUI();
if (!samePanel) {
  $("gate").hidden = true;
  notice("请从同源的 CPA 管理台打开 Agent 节点管理。", "bad");
} else if (credsAvailable) {
  useSaved(true);   // 安静尝试：没有保存的密钥时不打扰，出错时只给温和提示
}
