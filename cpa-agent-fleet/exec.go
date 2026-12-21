package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
)

type boundedOutput struct {
	bytes.Buffer
	N int
}

func (b *boundedOutput) Write(p []byte) (int, error) {
	n := len(p)
	if b.N > 0 {
		if len(p) > b.N {
			p = p[:b.N]
		}
		_, _ = b.Buffer.Write(p)
		b.N -= len(p)
	}
	return n, nil
}

func runCommand(ctx context.Context, name string, args []string, input []byte) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{
		"PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
		"HOMEBREW_NO_AUTO_UPDATE=1",
		"LANG=en_US.UTF-8",
	}
	for _, k := range []string{"HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR"} {
		if v := os.Getenv(k); v != "" {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
	cmd.Dir, _ = os.UserHomeDir()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return os.ErrProcessDone
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	}
	cmd.WaitDelay = 2 * time.Second
	if input != nil {
		cmd.Stdin = bytes.NewReader(input)
	}
	out := boundedOutput{N: 65536}
	cmd.Stdout, cmd.Stderr = &out, io.Discard
	err := cmd.Run()
	return out.String(), err
}

func sshArgs(n node, command ...string) []string {
	args := []string{"-o", "BatchMode=yes", "-o", "ConnectTimeout=7", "-o", "ConnectionAttempts=1", "-o", "StrictHostKeyChecking=yes"}
	if n.Jump != "" {
		args = append(args, "-J", n.Jump)
	}
	args = append(args, n.SSH)
	return append(args, command...)
}

func powershell(script string) []string {
	units := utf16.Encode([]rune(script))
	b := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(b[i*2:], u)
	}
	return []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-EncodedCommand", base64.StdEncoding.EncodeToString(b)}
}

var cliPattern = regexp.MustCompile(`^codex-cli ([0-9][A-Za-z0-9.-]{0,40})$`)
var claudePattern = regexp.MustCompile(`^[0-9][A-Za-z0-9.() -]{0,48}$`)
var daemonPattern = regexp.MustCompile(`^[0-9][A-Za-z0-9.-]{0,40}$`)

func parseProbe(out string) measured {
	p := measured{Checked: time.Now().UTC()}
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "FLEET_LINK":
			if v == "online" {
				p.Link = v
			}
		case "FLEET_CLI":
			if m := cliPattern.FindStringSubmatch(v); len(m) == 2 {
				p.CLI = m[1]
			}
		case "FLEET_DAEMON":
			var b struct {
				AppServerVersion string
				Status           string
			}
			if json.Unmarshal([]byte(v), &b) == nil && b.Status == "running" {
				p.Backend = "running"
				if daemonPattern.MatchString(b.AppServerVersion) {
					p.Daemon = b.AppServerVersion
				}
			}
		case "FLEET_MCP":
			if v == "registered" || v == "not_detected" {
				p.MCP = v
			}
		case "FLEET_CLAUDE":
			if claudePattern.MatchString(v) {
				p.Claude = v
			}
		case "FLEET_GATEWAY":
			if code, err := strconv.Atoi(v); err == nil && code >= 100 && code < 600 {
				p.Gateway = code
			}
		}
	}
	return p
}

func inspectNode(ctx context.Context, c inventory, n node) measured {
	gw := "http://" + c.Gateway
	if n.Platform == "mac" {
		_, port, _ := net.SplitHostPort(c.Gateway)
		gw = "http://127.0.0.1:" + port
	}
	var out string
	var err error
	if n.Platform == "windows" {
		script, _ := embedded.ReadFile("probes/windows.ps1")
		args := powershell(strings.ReplaceAll(string(script), "@GATEWAY@", gw))
		out, err = runCommand(ctx, "/usr/bin/ssh", sshArgs(n, args...), nil)
	} else {
		script, _ := embedded.ReadFile("probes/posix.sh")
		args := []string{"-s", "--", gw}
		if n.Platform == "mac" {
			out, err = runCommand(ctx, "/bin/sh", args, script)
		} else {
			out, err = runCommand(ctx, "/usr/bin/ssh", sshArgs(n, append([]string{"sh"}, args...)...), script)
		}
	}
	p := parseProbe(out)
	if p.Link != "online" {
		p.Link = "offline"
		if ctx.Err() != nil {
			p.Error = "连接或检测超时"
		} else {
			p.Error = "不能连接到已配置的节点"
		}
	} else if err != nil && p.CLI == "" {
		p.Error = "节点已连接，但未能读取 Codex CLI"
	} else if err != nil {
		p.Error = "部分检测没有完成"
	}
	return p
}

func upgradeCLI(ctx context.Context, n node, version string) error {
	var err error
	switch n.Platform {
	case "mac":
		_, err = runCommand(ctx, "/opt/homebrew/bin/brew", []string{"upgrade", "--cask", "codex"}, nil)
	case "windows":
		script, _ := embedded.ReadFile("probes/windows-upgrade.ps1")
		_, err = runCommand(ctx, "/usr/bin/ssh", sshArgs(n, powershell(strings.ReplaceAll(string(script), "@RELEASE@", version))...), nil)
	case "wsl":
		installer, fetchErr := download(ctx, "https://chatgpt.com/codex/install.sh", 256*1024)
		if fetchErr != nil {
			return errors.New("无法下载 OpenAI 官方安装脚本")
		}
		_, err = runCommand(ctx, "/usr/bin/ssh", sshArgs(n, "sh", "-s", "--", "--release", version), installer)
	default:
		return errors.New("不支持此节点类型")
	}
	if ctx.Err() != nil {
		return errors.New("安装超时，请重新检测节点后再试")
	}
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return fmt.Errorf("安装程序退出，状态码 %d", exit.ExitCode())
		}
		return errors.New("无法启动安装程序")
	}
	return nil
}
