package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type node struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Platform string `json:"platform"`
	SSH      string `json:"ssh,omitempty"`
	Jump     string `json:"jump,omitempty"`
}

type inventory struct {
	Gateway string `json:"gateway"`
	Nodes   []node `json:"nodes"`
}

var safeID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)
var stable = regexp.MustCompile(`^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$`)
var tailscaleRange = netip.MustParsePrefix("100.64.0.0/10")

func readInventory() (inventory, error) {
	var c inventory
	path := os.Getenv("CPA_AGENT_FLEET_INVENTORY")
	if path == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return c, errors.New("无法定位 Agent 节点清单")
		}
		path = filepath.Join(home, ".config", "cpa-agent-fleet", "nodes.json")
	}
	f, err := os.Open(path)
	if err != nil {
		return c, errors.New("未找到 Agent 节点清单，请在 Mac 的插件配置目录添加 nodes.json")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 32768 || info.Mode().Perm()&0077 != 0 {
		return c, errors.New("节点清单必须为权限 0600 的普通文件")
	}
	b, err := io.ReadAll(io.LimitReader(f, 32769))
	if err != nil || !decodeInventory(b, &c) || len(c.Nodes) == 0 || len(c.Nodes) > 24 {
		return c, errors.New("节点清单格式无效")
	}
	host, err := netip.ParseAddrPort(c.Gateway)
	if err != nil || host.Port() == 0 || !host.Addr().Is4() ||
		(!host.Addr().IsLoopback() && !tailscaleRange.Contains(host.Addr())) {
		return c, errors.New("网关只支持本机或 Tailscale IPv4:端口")
	}
	seen := map[string]bool{}
	for _, n := range c.Nodes {
		if !safeID.MatchString(n.ID) || seen[n.ID] || n.Label == "" || len(n.Label) > 100 {
			return c, errors.New("节点 ID 或名称无效")
		}
		seen[n.ID] = true
		switch n.Platform {
		case "mac":
			if n.SSH != "" || n.Jump != "" {
				return c, errors.New("Mac 本机节点不使用 SSH")
			}
		case "wsl", "windows":
			if !safeID.MatchString(n.SSH) || (n.Jump != "" && !safeID.MatchString(n.Jump)) {
				return c, errors.New("SSH 别名或跳板名无效")
			}
		default:
			return c, errors.New("节点平台无效")
		}
	}
	return c, nil
}

func decodeInventory(b []byte, c *inventory) bool {
	if len(b) > 32768 {
		return false
	}
	return json.Unmarshal(b, c) == nil
}

func (c inventory) find(id string) *node {
	for i := range c.Nodes {
		if c.Nodes[i].ID == id {
			return &c.Nodes[i]
		}
	}
	return nil
}

func validVersion(v string) bool { return stable.MatchString(v) }

func older(actual, target string) bool {
	if !validVersion(actual) || !validVersion(target) {
		return false
	}
	a, b := strings.Split(actual, "."), strings.Split(target, ".")
	for i := range a {
		x, _ := strconv.Atoi(a[i])
		y, _ := strconv.Atoi(b[i])
		if x != y {
			return x < y
		}
	}
	return false
}

type measured struct {
	Link    string    `json:"link,omitempty"`
	CLI     string    `json:"cli,omitempty"`
	Daemon  string    `json:"daemon,omitempty"`
	Backend string    `json:"backend,omitempty"`
	MCP     string    `json:"mcp,omitempty"`
	Claude  string    `json:"claude,omitempty"`
	Gateway int       `json:"gateway,omitempty"`
	Error   string    `json:"error,omitempty"`
	Checked time.Time `json:"checked,omitempty"`
}

type row struct {
	node
	measured
	Busy          string `json:"busy,omitempty"`
	Action        string `json:"action,omitempty"`
	CanUpgrade    bool   `json:"canUpgrade"`
	UpgradeReason string `json:"upgradeReason,omitempty"`
	DaemonNote    string `json:"daemonNote,omitempty"`
}

type fleetState struct {
	mu       sync.Mutex
	data     map[string]measured
	busy     map[string]string
	action   map[string]string
	latest   string
	latestAt time.Time
	checking bool
	relError bool
	slots    chan struct{}
	ctx      context.Context
	cancel   context.CancelFunc
}

func newFleet() *fleetState {
	ctx, cancel := context.WithCancel(context.Background())
	return &fleetState{
		data: map[string]measured{}, busy: map[string]string{}, action: map[string]string{},
		slots: make(chan struct{}, 4), ctx: ctx, cancel: cancel,
	}
}

var fleet = newFleet()

func stopFleet() { fleet.cancel() }

func (s *fleetState) snapshot(c inventory) any {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]row, 0, len(c.Nodes))
	for _, n := range c.Nodes {
		p := s.data[n.ID]
		why, daemonNote := "", ""
		switch {
		case s.busy[n.ID] != "":
			why = "节点正在检测或升级"
		case p.Link != "online":
			why = "请先检测节点"
		case s.relError || !validVersion(s.latest):
			why = "尚未确认官方最新版本"
		case p.CLI == s.latest:
			why = "CLI 已是最新稳定版"
		case !older(p.CLI, s.latest):
			why = "当前版本无需自动升级或无法比较"
		}
		if older(p.Daemon, s.latest) {
			daemonNote = "桌面后台仍是旧版；升级 CLI 不会切换后台"
			if n.Platform == "windows" {
				daemonNote += "。后台更新应在普通权限的 Windows 会话中运行"
			}
			if n.Platform == "wsl" {
				daemonNote += "。先确认后台没有正在执行的任务，再按它原来的启动方式更新"
			}
		}
		out = append(out, row{
			node: n, measured: p, Busy: s.busy[n.ID], Action: s.action[n.ID],
			CanUpgrade: why == "", UpgradeReason: why, DaemonNote: daemonNote,
		})
	}
	return map[string]any{
		"nodes": out, "latest": s.latest, "latestChecked": s.latestAt,
		"checkingRelease": s.checking, "releaseUnavailable": s.relError,
	}
}

func (s *fleetState) refresh(cfg inventory, only string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.checking && (s.latestAt.IsZero() || time.Since(s.latestAt) > 10*time.Minute) {
		s.checking = true
		go s.refreshRelease()
	}
	for _, n := range cfg.Nodes {
		if (only == "" || only == n.ID) && s.busy[n.ID] == "" {
			s.busy[n.ID] = "probe"
			go s.run(cfg, n, "")
		}
	}
}

func (s *fleetState) refreshRelease() {
	ctx, cancel := context.WithTimeout(s.ctx, 12*time.Second)
	defer cancel()
	b, err := download(ctx, "https://api.github.com/repos/openai/codex/releases/latest", 900*1024)
	var obj struct {
		Tag        string `json:"tag_name"`
		Prerelease bool   `json:"prerelease"`
	}
	v := ""
	if err == nil && json.Unmarshal(b, &obj) == nil && !obj.Prerelease {
		v = strings.TrimPrefix(obj.Tag, "rust-v")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checking, s.relError, s.latestAt = false, !validVersion(v), time.Now().UTC()
	if validVersion(v) {
		s.latest = v
	}
}

func (s *fleetState) upgrade(cfg inventory, n node, version string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.data[n.ID]
	if s.busy[n.ID] != "" {
		return errors.New("该节点正在检测或升级")
	}
	if s.relError || version != s.latest || time.Since(s.latestAt) > 30*time.Minute {
		return errors.New("版本信息已变化，请先刷新")
	}
	if p.Link != "online" || !older(p.CLI, version) {
		return errors.New("节点不可用或无需升级")
	}
	s.busy[n.ID] = "upgrade"
	s.action[n.ID] = ""
	go s.run(cfg, n, version)
	return nil
}

func (s *fleetState) bulkUpgrade(cfg inventory, version string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.relError || version != s.latest || time.Since(s.latestAt) > 30*time.Minute {
		return 0, errors.New("版本信息已变化，请先刷新")
	}
	count := 0
	for _, n := range cfg.Nodes {
		p := s.data[n.ID]
		if p.Link != "online" || s.busy[n.ID] != "" || !older(p.CLI, version) {
			continue
		}
		s.busy[n.ID] = "upgrade"
		s.action[n.ID] = ""
		go s.run(cfg, n, version)
		count++
	}
	if count == 0 {
		return 0, errors.New("没有需要升级的在线节点；CLI 和桌面后台分别显示")
	}
	return count, nil
}

func (s *fleetState) run(cfg inventory, n node, version string) {
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-s.ctx.Done():
		return
	}
	var result string
	var upgradeErr error
	if version != "" {
		ctx, cancel := context.WithTimeout(s.ctx, 8*time.Minute)
		upgradeErr = upgradeCLI(ctx, n, version)
		cancel()
	}
	ctx, cancel := context.WithTimeout(s.ctx, 24*time.Second)
	p := inspectNode(ctx, cfg, n)
	cancel()
	if version != "" {
		switch {
		case p.Link == "online" && validVersion(p.CLI) && !older(p.CLI, version):
			result = fmt.Sprintf("已核实 CLI %s；桌面后台版本见状态列", p.CLI)
		case upgradeErr != nil:
			result = fmt.Sprintf("升级未完成：%v", upgradeErr)
		default:
			result = "安装命令完成，尚未核实新版 CLI"
		}
	}
	s.mu.Lock()
	s.data[n.ID] = p
	if result != "" {
		s.action[n.ID] = result
	}
	delete(s.busy, n.ID)
	s.mu.Unlock()
}

var webClient = &http.Client{
	Timeout: 16 * time.Second,
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		h := req.URL.Hostname()
		if len(via) >= 5 || req.URL.Scheme != "https" ||
			(h != "chatgpt.com" && h != "cdn.openai.com" && h != "releases.openai.com" && h != "api.github.com") {
			return errors.New("unexpected download redirect")
		}
		return nil
	},
}

func download(ctx context.Context, url string, max int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "CPA-Agent-Fleet/0.1")
	r, err := webClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return nil, fmt.Errorf("upstream HTTP %d", r.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, max+1))
	if int64(len(b)) > max {
		return nil, errors.New("response too large")
	}
	return b, err
}
