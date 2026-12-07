package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// installDiagnosticStubs puts recording executables on PATH. ssMode is "",
// "fallback" (ss -lntp fails, ss -lnt succeeds), or "fail" (every ss exits 1).
func installDiagnosticStubs(t *testing.T, ssMode string) string {
	t.Helper()
	bin := t.TempDir()
	logPath := filepath.Join(bin, "argv.log")
	quotedLog := shellQuote(logPath)
	record := "printf '%s' \"$0\" >> " + quotedLog + "\n" +
		"for a in \"$@\"; do printf '\\t%s' \"$a\" >> " + quotedLog + "; done\n" +
		"printf '\\n' >> " + quotedLog + "\n"
	for _, name := range []string{"df", "ss", "journalctl", "systemctl", "docker"} {
		body := "#!/bin/sh\n" + record
		switch {
		case name == "ss" && ssMode == "fallback":
			body += "if [ \"$1\" = \"-lntp\" ]; then echo denied >&2; exit 1; fi\nprintf '%s\\n' 'LISTEN 22'\n"
		case name == "ss" && ssMode == "fail":
			body += "echo 'ss failed' >&2\nexit 1\n"
		case name == "ss":
			body += "printf '%s\\n' 'users:((\"sshd\",pid=1,fd=3))'\n"
		default:
			body += "printf '%s\\n' ok\n"
		}
		path := filepath.Join(bin, name)
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	return logPath
}

func recordedArgv(t *testing.T, logPath string) []string {
	t.Helper()
	data, err := os.ReadFile(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatal(err)
	}
	text := strings.TrimSuffix(string(data), "\n")
	if text == "" {
		return nil
	}
	return strings.Split(text, "\n")
}

func argvFields(line string) []string {
	return strings.Split(line, "\t")
}

func mustDecode(t *testing.T, raw string) diagnosticRequest {
	t.Helper()
	var r diagnosticRequest
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestInspectFixedArgvIgnoresHubFields(t *testing.T) {
	logPath := installDiagnosticStubs(t, "")
	cfg := config{
		DiskPath:        "/only-this",
		AllowedServices: map[string]bool{"nginx": true},
		Docker:          true,
	}

	disk := mustDecode(t, `{"type":"diagnostic_request","requestId":"d1","tool":"disk_usage","path":"/etc","since":"-1h","lines":3}`)
	ok, out := inspect(cfg, disk)
	if !ok || out != "ok\n" {
		t.Fatalf("disk_usage = %v %q", ok, out)
	}

	logs := mustDecode(t, `{"type":"diagnostic_request","requestId":"l1","tool":"recent_logs","service":"nginx","path":"/var/log/nginx","since":"2020-01-01","lines":1}`)
	ok, out = inspect(cfg, logs)
	if !ok || out != "ok\n" {
		t.Fatalf("recent_logs = %v %q", ok, out)
	}

	ok, out = inspect(cfg, diagnosticRequest{Tool: "listening_ports", Service: "nginx"})
	if !ok || strings.Contains(out, "Process owners unavailable.") {
		t.Fatalf("listening_ports success = %v %q", ok, out)
	}
	if out != "users:((\"sshd\",pid=1,fd=3))\n" {
		t.Fatalf("listening_ports content = %q", out)
	}

	ok, out = inspect(cfg, diagnosticRequest{Tool: "service_status", Service: "nginx"})
	if !ok || out != "ok\n" {
		t.Fatalf("service_status = %v %q", ok, out)
	}

	ok, out = inspect(cfg, diagnosticRequest{Tool: "docker_status"})
	if !ok || out != "ok\n" {
		t.Fatalf("docker_status = %v %q", ok, out)
	}

	got := recordedArgv(t, logPath)
	want := [][]string{
		{"df", "-P"},
		{"journalctl", "-u", "nginx", "--since", "-15min", "-n", "50", "--no-pager", "--output", "short-iso"},
		{"ss", "-lntp"},
		{"systemctl", "is-active", "nginx"},
		{"docker", "ps", "--format", "{{.Names}} {{.Status}} {{.Ports}}"},
	}
	if len(got) != len(want) {
		t.Fatalf("argv lines = %q", got)
	}
	for i, line := range got {
		fields := argvFields(line)
		if filepath.Base(fields[0]) != want[i][0] {
			t.Fatalf("command %d = %q, want %s", i, fields, want[i][0])
		}
		args := fields[1:]
		if strings.Join(args, "\x00") != strings.Join(want[i][1:], "\x00") {
			t.Fatalf("argv %d = %#v, want %#v", i, args, want[i][1:])
		}
	}
}

func TestInspectListeningPortsFallback(t *testing.T) {
	logPath := installDiagnosticStubs(t, "fallback")
	ok, out := inspect(config{}, diagnosticRequest{Tool: "listening_ports"})
	if !ok {
		t.Fatalf("fallback ok = false, content %q", out)
	}
	if out != "Process owners unavailable.\nLISTEN 22\n" {
		t.Fatalf("fallback content = %q", out)
	}
	got := recordedArgv(t, logPath)
	if len(got) != 2 || !strings.HasSuffix(argvFields(got[0])[0], "ss") || argvFields(got[0])[1] != "-lntp" || argvFields(got[1])[1] != "-lnt" {
		t.Fatalf("fallback argv = %q", got)
	}
}

func TestInspectListeningPortsBothFail(t *testing.T) {
	logPath := installDiagnosticStubs(t, "fail")
	ok, out := inspect(config{}, diagnosticRequest{Tool: "listening_ports"})
	if ok {
		t.Fatal("both ss commands failed and inspect reported success")
	}
	if strings.HasPrefix(out, "Process owners unavailable.") {
		t.Fatalf("total failure disguised as missing process owners: %q", out)
	}
	if !strings.Contains(out, "ss failed") {
		t.Fatalf("failure content = %q", out)
	}
	got := recordedArgv(t, logPath)
	if len(got) != 2 || argvFields(got[0])[1] != "-lntp" || argvFields(got[1])[1] != "-lnt" {
		t.Fatalf("both-fail argv = %q", got)
	}
}

func TestInspectRejectsClosedTools(t *testing.T) {
	logPath := installDiagnosticStubs(t, "")
	cfg := config{AllowedServices: map[string]bool{"nginx": true}, Docker: false}

	ok, out := inspect(cfg, mustDecode(t, `{"tool":"recent_logs","service":"sshd","since":"-15min","path":"/var/log","lines":50}`))
	if ok || out != "Service not allowlisted" {
		t.Fatalf("unlisted recent_logs = %v %q", ok, out)
	}
	ok, out = inspect(cfg, diagnosticRequest{Tool: "service_status", Service: "sshd"})
	if ok || out != "Service not allowlisted" {
		t.Fatalf("unlisted service_status = %v %q", ok, out)
	}
	ok, out = inspect(cfg, mustDecode(t, `{"tool":"cat","path":"/etc/passwd","service":"nginx"}`))
	if ok || out != "Unknown diagnostic tool" {
		t.Fatalf("unknown tool = %v %q", ok, out)
	}
	ok, out = inspect(cfg, diagnosticRequest{Tool: "docker_status", Service: "nginx"})
	if ok || out != "Docker inspection disabled by agent configuration" {
		t.Fatalf("docker disabled = %v %q", ok, out)
	}
	if got := recordedArgv(t, logPath); len(got) != 0 {
		t.Fatalf("closed tools executed %q", got)
	}
}
