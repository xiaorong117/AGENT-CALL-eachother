package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

type modelConfigFile struct {
	Path   string   `json:"path"`
	Kind   string   `json:"kind"`
	Models []string `json:"models"`
	Note   string   `json:"note,omitempty"`
}

type modelNode struct {
	node
	Source       bool              `json:"source"`
	Busy         string            `json:"busy,omitempty"`
	Checked      time.Time         `json:"checked"`
	Error        string            `json:"error,omitempty"`
	DefaultModel string            `json:"defaultModel,omitempty"`
	Catalog      []string          `json:"catalog"`
	CatalogPath  string            `json:"catalogPath,omitempty"`
	CatalogSHA   string            `json:"catalogSHA,omitempty"`
	ConfigPath   string            `json:"configPath,omitempty"`
	ConfigSHA    string            `json:"configSHA,omitempty"`
	Gateway      string            `json:"gateway,omitempty"`
	Configs      []modelConfigFile `json:"configs"`
	CPAListening bool              `json:"cpaListening"`
	Action       string            `json:"action,omitempty"`
}

type gatewayModel struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
}

type modelGateway struct {
	URL       string         `json:"url"`
	Reachable bool           `json:"reachable"`
	Models    []gatewayModel `json:"models"`
	Checked   time.Time      `json:"checked"`
	Error     string         `json:"error,omitempty"`
}

type modelTarget struct {
	ID       string   `json:"id"`
	Label    string   `json:"label"`
	Current  string   `json:"current,omitempty"`
	Added    []string `json:"added"`
	Removed  []string `json:"removed"`
	Changed  bool     `json:"changed"`
	Blocked  string   `json:"blocked,omitempty"`
	File     string   `json:"file,omitempty"`
	original modelNode
}

type modelPlan struct {
	ID          string        `json:"plan"`
	Expires     time.Time     `json:"expires"`
	Mode        string        `json:"mode"`
	Model       string        `json:"model,omitempty"`
	Source      string        `json:"source,omitempty"`
	Targets     []modelTarget `json:"targets"`
	sourceModel modelNode
}

type modelFleet struct {
	mu       sync.Mutex
	data     map[string]modelNode
	plans    map[string]modelPlan
	gateway  modelGateway
	checking bool
}

var modelState = modelFleet{data: map[string]modelNode{}, plans: map[string]modelPlan{}}

const catalogLimit = 3 * 1024 * 1024

func sourceID(cfg inventory) string {
	for _, n := range cfg.Nodes {
		if n.Platform == "mac" {
			return n.ID
		}
	}
	return ""
}

func (s *modelFleet) snapshot(cfg inventory) any {
	s.mu.Lock()
	defer s.mu.Unlock()
	source := sourceID(cfg)
	out := make([]modelNode, 0, len(cfg.Nodes))
	for _, n := range cfg.Nodes {
		p := s.data[n.ID]
		p.node = n
		p.Source = n.ID == source
		if p.Catalog == nil {
			p.Catalog = []string{}
		}
		if p.Configs == nil {
			p.Configs = []modelConfigFile{}
		}
		out = append(out, p)
	}
	gateway := s.gateway
	if gateway.Models == nil {
		gateway.Models = []gatewayModel{}
	}
	return map[string]any{"gateway": gateway, "nodes": out, "source": source, "checking": s.checking}
}

func (s *modelFleet) refresh(cfg inventory, only string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.checking {
		s.checking = true
		go func() {
			ctx, cancel := context.WithTimeout(fleet.ctx, 12*time.Second)
			defer cancel()
			result := queryGateway(ctx, cfg)
			s.mu.Lock()
			s.gateway, s.checking = result, false
			s.mu.Unlock()
		}()
	}
	for _, n := range cfg.Nodes {
		if only != "" && n.ID != only {
			continue
		}
		old := s.data[n.ID]
		if old.Busy != "" {
			continue
		}
		old.Busy = "probe"
		s.data[n.ID] = old
		go s.run(cfg, n, nil)
	}
}

func (s *modelFleet) run(cfg inventory, n node, req map[string]any) {
	select {
	case fleet.slots <- struct{}{}:
		defer func() { <-fleet.slots }()
	case <-fleet.ctx.Done():
		return
	}
	var result string
	if req != nil {
		ctx, cancel := context.WithTimeout(fleet.ctx, 40*time.Second)
		var applied struct {
			Backup string
			Error  string
		}
		err := runModelProbe(ctx, n, req, &applied)
		cancel()
		if err != nil || applied.Error != "" || applied.Backup == "" {
			result = "未应用：配置已变化或节点无法安全写入，请刷新后重试"
		} else {
			result = "已更新，备份：" + applied.Backup
		}
	}
	ctx, cancel := context.WithTimeout(fleet.ctx, 22*time.Second)
	defer cancel()
	var row modelNode
	err := runModelProbe(ctx, n, map[string]any{"mode": "probe"}, &row)
	row.node = n
	row.Checked = time.Now().UTC()
	if err != nil {
		row.Error = "未能探测节点的模型配置"
	}
	s.mu.Lock()
	if result == "" {
		result = s.data[n.ID].Action
	}
	row.Action = result
	s.data[n.ID] = row
	s.mu.Unlock()
}

func runModelProbe(ctx context.Context, n node, req map[string]any, dst any) error {
	b, err := json.Marshal(req)
	if err != nil {
		return err
	}
	code, err := embedded.ReadFile("probes/models.py")
	if err != nil {
		return err
	}
	input := append(code, []byte("\nimport base64\nmain(json.loads(base64.b64decode('"+base64.StdEncoding.EncodeToString(b)+"')))\n")...)
	var output string
	if n.Platform == "mac" {
		h, _ := os.UserHomeDir()
		p := filepath.Join(h, "miniforge3", "bin", "python3")
		if _, e := os.Stat(p); e != nil {
			p = "/opt/homebrew/bin/python3"
		}
		if _, e := os.Stat(p); e != nil {
			p = "/usr/bin/python3"
		}
		output, err = runCommand(ctx, p, []string{"-"}, input)
	} else if n.Platform == "windows" {
		const script = `$ProgressPreference='SilentlyContinue'
$p=Join-Path $env:USERPROFILE '.local/share/agent-call-runtime/python313/python.exe'
if (-not (Test-Path -LiteralPath $p)) {$p=(Get-Command python.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source}
if (-not $p) {exit 1}
& $p -
exit $LASTEXITCODE`
		output, err = runCommand(ctx, "/usr/bin/ssh", sshArgs(n, powershell(script)...), input)
	} else {
		output, err = runCommand(ctx, "/usr/bin/ssh", sshArgs(n, "python3", "-"), input)
	}
	if err != nil {
		return err
	}
	for _, line := range strings.Split(output, "\n") {
		if payload, ok := strings.CutPrefix(strings.TrimSpace(line), "FLEET_MODELS="); ok {
			return json.Unmarshal([]byte(payload), dst)
		}
	}
	return errors.New("model probe produced no usable data")
}

func queryGateway(ctx context.Context, cfg inventory) modelGateway {
	g := modelGateway{URL: "http://" + cfg.Gateway + "/v1", Checked: time.Now().UTC()}
	h, _ := os.UserHomeDir()
	p := filepath.Join(h, ".config", "cliproxy-ai-bridge", "gateway.key")
	stat, err := os.Stat(p)
	if err != nil || !stat.Mode().IsRegular() || stat.Mode().Perm()&0077 != 0 || stat.Size() > 4096 {
		g.Error = "Mac 本机没有可用的 CPA 调用密钥文件"
		return g
	}
	key, err := os.ReadFile(p)
	if err != nil || strings.TrimSpace(string(key)) == "" {
		g.Error = "无法读取 CPA 调用密钥"
		return g
	}
	_, port, err := net.SplitHostPort(cfg.Gateway)
	if err != nil {
		g.Error = "网关地址无效"
		return g
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:"+port+"/v1/models", nil)
	if err != nil {
		g.Error = "网关地址无效"
		return g
	}
	r.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(key)))
	client := http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(r)
	if err != nil {
		g.Error = "未连通 Mac 本机模型网关"
		return g
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		g.Error = fmt.Sprintf("模型网关返回 HTTP %d", resp.StatusCode)
		return g
	}
	var doc struct {
		Data []struct {
			ID    string `json:"id"`
			Owner string `json:"owned_by"`
		} `json:"data"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 1024*1024)).Decode(&doc) != nil {
		g.Error = "网关模型列表格式无法识别"
		return g
	}
	seen := map[string]bool{}
	for _, entry := range doc.Data {
		if !validModelID(entry.ID) || seen[entry.ID] {
			continue
		}
		seen[entry.ID] = true
		provider := entry.Owner
		if provider == "" || len(provider) > 100 {
			provider = "未标注"
		}
		g.Models = append(g.Models, gatewayModel{entry.ID, provider})
		if len(g.Models) >= 512 {
			break
		}
	}
	sort.Slice(g.Models, func(i, j int) bool { return g.Models[i].ID < g.Models[j].ID })
	g.Reachable = true
	return g
}

func validModelID(s string) bool {
	if len(s) == 0 || len(s) > 120 {
		return false
	}
	for i, r := range s {
		base := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9'
		if !base && (i == 0 || !strings.ContainsRune("._:/-", r)) {
			return false
		}
	}
	return true
}

func sharedGateway(cfg inventory, n node, nodeURL string) bool {
	if nodeURL == "http://"+cfg.Gateway+"/v1" {
		return true
	}
	_, port, e := net.SplitHostPort(cfg.Gateway)
	return e == nil && n.Platform == "mac" && (nodeURL == "http://127.0.0.1:"+port+"/v1" || nodeURL == "http://localhost:"+port+"/v1")
}

func diffModels(from, to []string) []string {
	out := []string{}
	for _, x := range to {
		if !slices.Contains(from, x) {
			out = append(out, x)
		}
	}
	return out
}

func (s *modelFleet) preview(cfg inventory, mode, model string, ids []string) (modelPlan, error) {
	if len(ids) == 0 || len(ids) > len(cfg.Nodes) || (mode != "catalog" && mode != "default") || (mode == "default" && !validModelID(model)) {
		return modelPlan{}, errors.New("请选择节点和有效的更新方式")
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return modelPlan{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.gateway.Reachable || time.Since(s.gateway.Checked) > 20*time.Minute {
		return modelPlan{}, errors.New("请先刷新，确认 Mac 网关可用")
	}
	p := modelPlan{ID: hex.EncodeToString(nonce[:]), Expires: time.Now().Add(5 * time.Minute), Mode: mode, Model: model, Targets: []modelTarget{}}
	source := sourceID(cfg)
	src := s.data[source]
	if mode == "catalog" {
		if src.Busy != "" || src.Error != "" || len(src.Catalog) == 0 || !sharedGateway(cfg, src.node, src.Gateway) {
			return modelPlan{}, errors.New("请先检测 Mac 本机，确认模型目录和网关可用")
		}
		p.Source = source
		p.sourceModel = src
	} else if !slices.ContainsFunc(s.gateway.Models, func(m gatewayModel) bool { return m.ID == model }) {
		return modelPlan{}, errors.New("所选模型未在 Mac 网关的实时列表中出现")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		n := cfg.find(id)
		if n == nil || seen[id] {
			return modelPlan{}, errors.New("存在重复或未登记节点")
		}
		seen[id] = true
		x := s.data[id]
		t := modelTarget{ID: id, Label: n.Label, Current: x.DefaultModel, Added: []string{}, Removed: []string{}, original: x}
		switch {
		case x.Busy != "" || x.Error != "" || len(x.Catalog) == 0 || time.Since(x.Checked) > 20*time.Minute:
			t.Blocked = "先刷新该节点的模型配置"
		case !sharedGateway(cfg, *n, x.Gateway):
			t.Blocked = "此节点没有连接到同一个 Mac 网关"
		case mode == "catalog":
			t.File = x.CatalogPath
			if id == source {
				t.Blocked = "Mac 已经是目录来源"
			} else if !slices.Contains(src.Catalog, x.DefaultModel) {
				t.Blocked = "统一后的目录没有此节点当前模型，先选择合适的默认模型"
			} else {
				t.Added = diffModels(x.Catalog, src.Catalog)
				t.Removed = diffModels(src.Catalog, x.Catalog)
				t.Changed = src.CatalogSHA != x.CatalogSHA
			}
		case mode == "default":
			t.File = x.ConfigPath
			if !slices.Contains(x.Catalog, model) {
				t.Blocked = "节点的本地目录尚未包含此模型"
			} else {
				t.Changed = model != x.DefaultModel
			}
		}
		p.Targets = append(p.Targets, t)
	}
	for id, v := range s.plans {
		if time.Now().After(v.Expires) {
			delete(s.plans, id)
		}
	}
	if len(s.plans) >= 20 {
		return modelPlan{}, errors.New("待确认预览太多，请稍后再试")
	}
	s.plans[p.ID] = p
	return p, nil
}

func (s *modelFleet) apply(cfg inventory, id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.plans[id]
	if !ok || time.Now().After(p.Expires) {
		return "", errors.New("预览已失效，请重新预览")
	}
	var payload string
	if p.Mode == "catalog" {
		file, err := os.Open(p.sourceModel.CatalogPath)
		if err != nil {
			return "", errors.New("Mac 模型目录已变化，请重新预览")
		}
		defer file.Close()
		info, statErr := file.Stat()
		if statErr != nil || !info.Mode().IsRegular() {
			return "", errors.New("模型目录不是普通文件")
		}
		data, readErr := io.ReadAll(io.LimitReader(file, catalogLimit+1))
		hash := sha256.Sum256(data)
		if readErr != nil || len(data) > catalogLimit || hex.EncodeToString(hash[:]) != p.sourceModel.CatalogSHA {
			return "", errors.New("Mac 模型目录已变化，请重新预览")
		}
		payload = base64.StdEncoding.EncodeToString(data)
	}
	for _, t := range p.Targets {
		if t.Blocked != "" || !t.Changed {
			continue
		}
		n := cfg.find(t.ID)
		x := s.data[t.ID]
		if n == nil || *n != t.original.node || x.Busy != "" || x.Gateway != t.original.Gateway || x.CatalogSHA != t.original.CatalogSHA || x.ConfigSHA != t.original.ConfigSHA {
			return "", errors.New("节点状态已变化，请重新预览")
		}
	}
	delete(s.plans, id)
	count := 0
	for _, t := range p.Targets {
		if t.Blocked != "" || !t.Changed {
			continue
		}
		x := t.original
		row := s.data[t.ID]
		row.Busy = "apply"
		row.Action = ""
		s.data[t.ID] = row
		req := map[string]any{"mode": p.Mode, "model": p.Model, "configSHA": x.ConfigSHA, "catalogSHA": x.CatalogSHA,
			"configPath": x.ConfigPath, "catalogPath": x.CatalogPath, "gateway": x.Gateway, "payload": payload}
		go s.run(cfg, *cfg.find(t.ID), req)
		count++
	}
	if count == 0 {
		return "", errors.New("没有需要更新且满足条件的节点")
	}
	return fmt.Sprintf("已提交 %d 个节点，未修改 CPA 上游配置", count), nil
}
