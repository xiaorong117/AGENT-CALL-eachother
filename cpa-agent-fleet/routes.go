package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

const (
	id       = "cpa-agent-fleet"
	api      = "/v0/management/plugins/" + id
	resource = "/v0/resource/plugins/" + id
)

//go:embed ui/* probes/*
var embedded embed.FS

type request struct {
	Method string
	Path   string
	Body   []byte
}

type response struct {
	StatusCode int
	Headers    http.Header
	Body       []byte
}

func reply(code int, kind string, body []byte) response {
	h := http.Header{
		"Content-Type":           {kind},
		"Cache-Control":          {"no-store"},
		"X-Content-Type-Options": {"nosniff"},
		"Referrer-Policy":        {"no-referrer"},
	}
	if strings.HasPrefix(kind, "text/html") {
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'")
	}
	return response{code, h, body}
}

func jsonReply(code int, body any) response {
	b, err := json.Marshal(body)
	if err != nil {
		return reply(500, "application/json", []byte(`{"error":"无法生成响应"}`))
	}
	return reply(code, "application/json; charset=utf-8", b)
}

func errReply(code int, msg string) response {
	return jsonReply(code, map[string]string{"error": msg})
}

func dispatch(method string, raw []byte) (any, error) {
	switch method {
	case "plugin.register", "plugin.reconfigure":
		return map[string]any{
			"schema_version": 6,
			"metadata": map[string]any{
				"Name": id, "Version": "0.2.0", "Author": "xiaorong117",
				"GitHubRepository": "https://github.com/xiaorong117/AGENT-CALL-eachother",
				"ConfigFields":     []any{},
			},
			"capabilities": map[string]bool{"management_api": true},
		}, nil
	case "management.register":
		return map[string]any{
			"resources": []map[string]string{
				{"Path": "/ui", "Menu": "Agent 节点管理", "Description": "查看 Codex、后台、CLIProxyAPI 和本机 MCP 协作状态"},
				{"Path": "/app.js"},
				{"Path": "/app.css"},
				{"Path": "/credentials.js"},
			},
			"routes": []map[string]string{
				{"Method": "GET", "Path": api + "/state"},
				{"Method": "POST", "Path": api + "/refresh"},
				{"Method": "POST", "Path": api + "/upgrade"},
				{"Method": "POST", "Path": api + "/bulk-upgrade"},
				{"Method": "GET", "Path": api + "/models/state"},
				{"Method": "POST", "Path": api + "/models/refresh"},
				{"Method": "POST", "Path": api + "/models/preview"},
				{"Method": "POST", "Path": api + "/models/apply"},
			},
		}, nil
	case "management.handle":
		var req request
		if err := json.Unmarshal(raw, &req); err != nil {
			return errReply(400, "请求格式无效"), nil
		}
		return handle(req), nil
	default:
		return nil, errors.New("unknown plugin method")
	}
}

func handle(req request) response {
	// Browser resources are intentionally public and contain only static UI.
	switch req.Method + " " + req.Path {
	case "GET " + resource + "/ui":
		b, _ := embedded.ReadFile("ui/index.html")
		return reply(200, "text/html; charset=utf-8", b)
	case "GET " + resource + "/app.js":
		b, _ := embedded.ReadFile("ui/app.js")
		return reply(200, "application/javascript; charset=utf-8", b)
	case "GET " + resource + "/app.css":
		b, _ := embedded.ReadFile("ui/app.css")
		return reply(200, "text/css; charset=utf-8", b)
	case "GET " + resource + "/credentials.js":
		b, _ := embedded.ReadFile("ui/credentials.js")
		return reply(200, "application/javascript; charset=utf-8", b)
	}

	methodPath := req.Method + " " + req.Path
	if methodPath != "GET "+api+"/state" && methodPath != "POST "+api+"/refresh" && methodPath != "POST "+api+"/upgrade" &&
		methodPath != "POST "+api+"/bulk-upgrade" && methodPath != "GET "+api+"/models/state" &&
		methodPath != "POST "+api+"/models/refresh" && methodPath != "POST "+api+"/models/preview" && methodPath != "POST "+api+"/models/apply" {
		return errReply(404, "请求不存在")
	}
	// These routes are registered exclusively in the host's authenticated management group.
	cfg, err := readInventory()
	if err != nil {
		return errReply(503, err.Error())
	}
	switch methodPath {
	case "GET " + api + "/state":
		return jsonReply(200, fleet.snapshot(cfg))
	case "POST " + api + "/refresh":
		var body struct {
			Node string `json:"node"`
		}
		if !decodeBody(req.Body, &body) {
			return errReply(400, "请求格式无效")
		}
		if body.Node != "" && cfg.find(body.Node) == nil {
			return errReply(404, "节点不在配置清单中")
		}
		fleet.refresh(cfg, body.Node)
		return jsonReply(202, fleet.snapshot(cfg))
	case "POST " + api + "/upgrade":
		var body struct {
			Node    string `json:"node"`
			Version string `json:"version"`
		}
		if !decodeBody(req.Body, &body) || !validVersion(body.Version) {
			return errReply(400, "缺少有效的目标版本")
		}
		n := cfg.find(body.Node)
		if n == nil {
			return errReply(404, "节点不在配置清单中")
		}
		if err := fleet.upgrade(cfg, *n, body.Version); err != nil {
			return errReply(409, err.Error())
		}
		return jsonReply(202, fleet.snapshot(cfg))
	case "POST " + api + "/bulk-upgrade":
		var body struct {
			Version string `json:"version"`
		}
		if !decodeBody(req.Body, &body) || !validVersion(body.Version) {
			return errReply(400, "缺少有效的目标版本")
		}
		count, err := fleet.bulkUpgrade(cfg, body.Version)
		if err != nil {
			return errReply(409, err.Error())
		}
		return jsonReply(202, map[string]any{"queued": count, "message": fmt.Sprintf("已提交 %d 个节点的 CLI 升级", count)})
	case "GET " + api + "/models/state":
		return jsonReply(200, modelState.snapshot(cfg))
	case "POST " + api + "/models/refresh":
		var body struct {
			Node string `json:"node"`
		}
		if !decodeBody(req.Body, &body) {
			return errReply(400, "请求格式无效")
		}
		if body.Node != "" && cfg.find(body.Node) == nil {
			return errReply(404, "节点不在配置清单中")
		}
		modelState.refresh(cfg, body.Node)
		return jsonReply(202, modelState.snapshot(cfg))
	case "POST " + api + "/models/preview":
		var body struct {
			Mode  string   `json:"mode"`
			Model string   `json:"model"`
			Nodes []string `json:"nodes"`
		}
		if !decodeBody(req.Body, &body) {
			return errReply(400, "请求格式无效")
		}
		plan, err := modelState.preview(cfg, body.Mode, body.Model, body.Nodes)
		if err != nil {
			return errReply(409, err.Error())
		}
		return jsonReply(200, plan)
	case "POST " + api + "/models/apply":
		var body struct {
			Plan string `json:"plan"`
		}
		if !decodeBody(req.Body, &body) {
			return errReply(400, "请求格式无效")
		}
		message, err := modelState.apply(cfg, body.Plan)
		if err != nil {
			return errReply(409, err.Error())
		}
		return jsonReply(202, map[string]string{"message": message})
	default:
		panic(fmt.Sprintf("unmatched route: %s", methodPath))
	}
}

func decodeBody[T any](b []byte, dst *T) bool {
	if len(b) == 0 || len(b) > 1024 {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(dst); err != nil {
		return false
	}
	var tail any
	return d.Decode(&tail) == io.EOF
}
