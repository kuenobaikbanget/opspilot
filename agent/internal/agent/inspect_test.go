package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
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
	for _, name := range []string{"df", "ss", "journalctl", "systemctl", "docker", "ps"} {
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

	// The three new tools take no Hub-controlled arguments: hostile extra fields
	// are ignored and the fixed argv still runs.
	tops := mustDecode(t, `{"type":"diagnostic_request","requestId":"t1","tool":"top_processes","service":"nginx","lines":999}`)
	ok, out = inspect(cfg, tops)
	if !ok || out != "ok\n" {
		t.Fatalf("top_processes = %v %q", ok, out)
	}

	oom := mustDecode(t, `{"type":"diagnostic_request","requestId":"o1","tool":"oom_events","since":"2020-01-01","lines":1,"service":"nginx"}`)
	ok, out = inspect(cfg, oom)
	if !ok || out != "ok\n" {
		t.Fatalf("oom_events = %v %q", ok, out)
	}

	dlogs := mustDecode(t, `{"type":"diagnostic_request","requestId":"c1","tool":"docker_logs","service":"storefront","tail":999,"since":"-1h"}`)
	ok, out = inspect(cfg, dlogs)
	if !ok || out != "ok\n" {
		t.Fatalf("docker_logs = %v %q", ok, out)
	}

	got := recordedArgv(t, logPath)
	want := [][]string{
		{"df", "-P"},
		{"journalctl", "-u", "nginx", "--since", "-15min", "-n", "50", "--no-pager", "--output", "short-iso"},
		{"ss", "-lntp"},
		{"systemctl", "is-active", "nginx"},
		{"docker", "ps", "--format", "{{.Names}} {{.Status}} {{.Ports}}"},
		{"ps", "-eo", "pid,ppid,comm,%cpu,%mem", "--sort=-%cpu"},
		{"journalctl", "-k", "--since", "-30min", "-n", "40", "--no-pager", "--output", "short-iso"},
		{"docker", "logs", "--tail", "50", "--since", "15m", "storefront"},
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

func TestInspectDockerLogsClosedPaths(t *testing.T) {
	logPath := installDiagnosticStubs(t, "")
	cfg := config{AllowedServices: map[string]bool{"nginx": true}, Docker: false}

	// Docker disabled: the tool is refused before any execution.
	ok, out := inspect(cfg, diagnosticRequest{Tool: "docker_logs", Service: "storefront"})
	if ok || out != "Docker inspection disabled by agent configuration" {
		t.Fatalf("docker_logs with docker disabled = %v %q", ok, out)
	}

	// Unsafe container names are rejected before docker ever runs: a leading "-"
	// (option injection), shell metacharacters, whitespace, empty, over-long and
	// non-alphanumeric-leading names.
	cfg.Docker = true
	for _, name := range []string{
		"--tail",
		"-",
		"storefront;rm -rf /",
		"storefront|cat /etc/passwd",
		"store front",
		"",
		".hidden",
		"_underscore",
		strings.Repeat("x", 129),
		"store\nfront",
	} {
		ok, out = inspect(cfg, diagnosticRequest{Tool: "docker_logs", Service: name})
		if ok || out != "Invalid container name" {
			t.Fatalf("docker_logs with unsafe container name %q = %v %q", name, ok, out)
		}
	}
	if got := recordedArgv(t, logPath); len(got) != 0 {
		t.Fatalf("rejected docker_logs calls executed %q", got)
	}

	// A strictly valid name still runs the fixed command.
	ok, out = inspect(cfg, diagnosticRequest{Tool: "docker_logs", Service: "storefront"})
	if !ok || out != "ok\n" {
		t.Fatalf("docker_logs with valid name = %v %q", ok, out)
	}
	got := recordedArgv(t, logPath)
	if len(got) != 1 {
		t.Fatalf("docker_logs argv = %q", got)
	}
	fields := argvFields(got[0])
	want := []string{"docker", "logs", "--tail", "50", "--since", "15m", "storefront"}
	if filepath.Base(fields[0]) != "docker" || strings.Join(fields[1:], "\x00") != strings.Join(want[1:], "\x00") {
		t.Fatalf("docker_logs argv = %#v, want %#v", fields, want)
	}
}

func TestReadConfigAutoAllowsOptedInSystemdUnit(t *testing.T) {
	installDiagnosticStubs(t, "")
	t.Setenv("OPSPILOT_ALLOWED_SERVICES", "nginx")
	t.Setenv("OPSPILOT_SYSTEMD_UNIT", "myapp.service")
	cfg := readConfig()
	if !cfg.AllowedServices["myapp.service"] {
		t.Fatal("valid OPSPILOT_SYSTEMD_UNIT was not allowlisted")
	}
	if !cfg.AllowedServices["nginx"] {
		t.Fatal("explicit OPSPILOT_ALLOWED_SERVICES entry was lost")
	}
	// The opted-in unit is usable by the service tools; an un-allowlisted other
	// service is still rejected without weakening OPSPILOT_ALLOWED_SERVICES.
	ok, out := inspect(cfg, diagnosticRequest{Tool: "service_status", Service: "myapp.service"})
	if !ok || out != "ok\n" {
		t.Fatalf("service_status for opted-in unit = %v %q", ok, out)
	}
	ok, out = inspect(cfg, diagnosticRequest{Tool: "recent_logs", Service: "myapp.service"})
	if !ok || out != "ok\n" {
		t.Fatalf("recent_logs for opted-in unit = %v %q", ok, out)
	}
	ok, out = inspect(cfg, diagnosticRequest{Tool: "service_status", Service: "other.service"})
	if ok || out != "Service not allowlisted" {
		t.Fatalf("un-allowlisted service = %v %q", ok, out)
	}
}

func TestReadConfigRejectsInvalidSystemdUnitOptIn(t *testing.T) {
	installDiagnosticStubs(t, "")
	t.Setenv("OPSPILOT_ALLOWED_SERVICES", "nginx")
	for _, unit := range []string{"myapp", "myapp.service extra", "-unit.service", "../../etc/passwd", strings.Repeat("x", 80) + ".service"} {
		t.Setenv("OPSPILOT_SYSTEMD_UNIT", unit)
		cfg := readConfig()
		if cfg.AllowedServices[unit] {
			t.Fatalf("invalid OPSPILOT_UNIT %q was allowlisted", unit)
		}
	}
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func TestInspectTopProcessesCapsLinesAndDrainsBusyHost(t *testing.T) {
	bin := t.TempDir()
	// Generate 1,500 lines (~75 KiB > workloadOutputCap 32 KiB) so ps would trip
	// runBoundedCommand's 32 KiB cap if top_processes didn't cap & drain safely.
	script := `#!/bin/sh
printf '  PID  PPID COMMAND         %%CPU %%MEM\n'
i=1
while [ "$i" -le 1500 ]; do
  printf '%5d     1 worker-%04d     12.3  1.2\n' "$i" "$i"
  i=$((i + 1))
done
`
	psPath := filepath.Join(bin, "ps")
	if err := os.WriteFile(psPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	ok, out := inspect(config{}, diagnosticRequest{Tool: "top_processes"})
	if !ok {
		t.Fatalf("top_processes on busy host failed: %q", out)
	}
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	if len(lines) != topProcessesMaxLines {
		t.Fatalf("line count = %d, want %d", len(lines), topProcessesMaxLines)
	}
	if !strings.Contains(lines[0], "PID") || !strings.Contains(lines[1], "worker-0001") {
		t.Fatalf("expected header and top line preserved, got %q / %q", lines[0], lines[1])
	}
	if utf16Len(out) > maxDiagnosticResultContentChars {
		t.Fatalf("utf16Len = %d > %d", utf16Len(out), maxDiagnosticResultContentChars)
	}
}

func TestInspectTopProcessesPreservesFailure(t *testing.T) {
	bin := t.TempDir()
	psPath := filepath.Join(bin, "ps")
	if err := os.WriteFile(psPath, []byte("#!/bin/sh\necho 'ps failed' >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	ok, out := inspect(config{}, diagnosticRequest{Tool: "top_processes"})
	if ok || !strings.Contains(out, "ps failed") {
		t.Fatalf("expected failure with stderr, got ok=%v out=%q", ok, out)
	}
}

func TestBoundDiagnosticContentRespectsKeepSemanticsAndUTF16Limit(t *testing.T) {
	short := "short output\n"
	if got := boundDiagnosticContent("docker_logs", short, maxDiagnosticResultContentChars); got != short {
		t.Fatalf("short content modified: %q", got)
	}

	// Head-kept tool: keep leading lines up to maxDiagnosticResultContentChars UTF-16 units.
	headInput := "HEAD_START:" + strings.Repeat("a", 16050) + ":HEAD_END"
	headGot := boundDiagnosticContent("top_processes", headInput, maxDiagnosticResultContentChars)
	if !strings.HasPrefix(headGot, "HEAD_START:") || strings.Contains(headGot, ":HEAD_END") {
		t.Fatalf("head-kept tool did not keep head: prefix=%q", headGot[:30])
	}
	if utf16Len(headGot) != maxDiagnosticResultContentChars {
		t.Fatalf("head utf16Len = %d, want %d", utf16Len(headGot), maxDiagnosticResultContentChars)
	}

	// Tail-kept tools: keep newest trailing lines up to maxDiagnosticResultContentChars UTF-16 units.
	for _, tool := range []string{"docker_logs", "recent_logs", "oom_events"} {
		tailInput := "OLD_LINE:" + strings.Repeat("b", 16050) + ":NEW_LINE"
		tailGot := boundDiagnosticContent(tool, tailInput, maxDiagnosticResultContentChars)
		if !strings.HasSuffix(tailGot, ":NEW_LINE") || strings.Contains(tailGot, "OLD_LINE:") {
			t.Fatalf("%s did not keep tail", tool)
		}
		if utf16Len(tailGot) != maxDiagnosticResultContentChars {
			t.Fatalf("%s tail utf16Len = %d, want %d", tool, utf16Len(tailGot), maxDiagnosticResultContentChars)
		}
	}

	// Non-BMP UTF-8 (4-byte emoji = 2 UTF-16 units) never splits a rune or exceeds UTF-16 cap.
	emojis := strings.Repeat("🔥", 9000) // 18,000 UTF-16 code units
	for _, tool := range []string{"top_processes", "docker_logs"} {
		bounded := boundDiagnosticContent(tool, emojis, maxDiagnosticResultContentChars)
		if utf16Len(bounded) > maxDiagnosticResultContentChars {
			t.Fatalf("%s emoji utf16Len = %d > %d", tool, utf16Len(bounded), maxDiagnosticResultContentChars)
		}
		if !strings.HasPrefix(bounded, "🔥") || !strings.HasSuffix(bounded, "🔥") {
			t.Fatalf("%s split a multi-byte UTF-8 rune", tool)
		}
	}
}

func TestTailByteCaptureWrapAndUTF8Boundary(t *testing.T) {
	// Sequential writes crossing maxBytes wrap cleanly and drop split leading UTF-8 bytes.
	capBuf := tailByteCapture{maxBytes: 6, drainCap: 100}
	if _, err := capBuf.Write([]byte("🔥")); err != nil { // 4 bytes
		t.Fatal(err)
	}
	if _, err := capBuf.Write([]byte("abcd")); err != nil { // total 8 bytes -> keeps last 6 bytes: 2 tail bytes of 🔥 + "abcd"
		t.Fatal(err)
	}
	got := capBuf.String()
	if got != "abcd" {
		t.Fatalf("wrapped UTF-8 tail = %q, want %q", got, "abcd")
	}

	// Single write larger than maxBytes retains exact tail and marks wrapped.
	big := tailByteCapture{maxBytes: 5, drainCap: 100}
	if _, err := big.Write([]byte("0123456789")); err != nil {
		t.Fatal(err)
	}
	if got := big.String(); got != "56789" {
		t.Fatalf("oversized single write tail = %q, want %q", got, "56789")
	}

	// Exact maxBytes initial write does not strip valid leading bytes.
	exact := tailByteCapture{maxBytes: 4, drainCap: 100}
	if _, err := exact.Write([]byte("🔥")); err != nil {
		t.Fatal(err)
	}
	if got := exact.String(); got != "🔥" {
		t.Fatalf("exact write = %q, want %q", got, "🔥")
	}

	// Exceeding drainCap returns an error.
	if _, err := exact.Write([]byte(strings.Repeat("x", 100))); err == nil {
		t.Fatal("expected output cap exceeded error when drainCap exceeded")
	}
}

func TestInspectDockerLogsLargeStderrAndStdoutPreservesTail(t *testing.T) {
	t.Run("stderr_over_4KiB_succeeds", func(t *testing.T) {
		bin := t.TempDir()
		// Emit ~10 KiB purely on stderr (> workloadStderrCap 4 KiB).
		script := `#!/bin/sh
i=1
while [ "$i" -le 50 ]; do
  printf 'stderr-line-%04d: %0180d\n' "$i" 0 >&2
  i=$((i + 1))
done
`
		if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin)

		ok, out := inspect(config{Docker: true}, diagnosticRequest{Tool: "docker_logs", Service: "storefront"})
		if !ok {
			t.Fatalf("docker_logs with >4KiB stderr failed: %q", out)
		}
		if !strings.Contains(out, "stderr-line-0001:") || !strings.Contains(out, "stderr-line-0050:") {
			t.Fatalf("expected all 50 stderr lines (~10 KiB) preserved, got len=%d", len(out))
		}
	})

	t.Run("combined_stdout_and_stderr_over_32KiB_keeps_tail", func(t *testing.T) {
		bin := t.TempDir()
		// Emit >45 KiB across stdout and stderr (> workloadOutputCap 32 KiB) with multi-byte UTF-8.
		script := `#!/bin/sh
printf 'OLD_STDOUT_PREFIX %0900d\n' 0
printf 'OLD_STDERR_PREFIX %0900d\n' 0 >&2
i=1
while [ "$i" -le 50 ]; do
  printf 'stdout-%04d 🔥 %0420d\n' "$i" 0
  printf 'stderr-%04d 🔥 %0420d\n' "$i" 0 >&2
  i=$((i + 1))
done
printf 'NEWEST_STDERR_TAIL\n' >&2
`
		if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin)

		ok, out := inspect(config{Docker: true}, diagnosticRequest{Tool: "docker_logs", Service: "storefront"})
		if !ok {
			t.Fatalf("docker_logs with >32KiB combined output failed: %q", out)
		}
		if !utf8.ValidString(out) {
			t.Fatal("docker_logs output is not valid UTF-8")
		}
		if utf16Len(out) > maxDiagnosticResultContentChars {
			t.Fatalf("utf16Len = %d > %d", utf16Len(out), maxDiagnosticResultContentChars)
		}
		if strings.Contains(out, "OLD_STDOUT_PREFIX") || strings.Contains(out, "OLD_STDERR_PREFIX") {
			t.Fatal("expected oldest stdout/stderr prefix to be trimmed")
		}
		if !strings.Contains(out, "stdout-0050") || !strings.Contains(out, "stderr-0050") || !strings.HasSuffix(out, "NEWEST_STDERR_TAIL\n") {
			t.Fatalf("expected newest stdout/stderr tail preserved, tail=%q", out[max(0, len(out)-200):])
		}
	})

	t.Run("preserves_failure_and_stderr_error", func(t *testing.T) {
		bin := t.TempDir()
		script := "#!/bin/sh\necho 'Error response from daemon: No such container: storefront' >&2\nexit 1\n"
		if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin)

		ok, out := inspect(config{Docker: true}, diagnosticRequest{Tool: "docker_logs", Service: "storefront"})
		if ok || !strings.Contains(out, "No such container: storefront") {
			t.Fatalf("expected failure with stderr error, got ok=%v out=%q", ok, out)
		}
	})
}

func TestInspectRecentLogsAndOOMEventsLargeOutputKeepsTail(t *testing.T) {
	bin := t.TempDir()
	// Emit ~40 KiB (> workloadOutputCap 32 KiB) so journalctl logs preserve the newest tail.
	script := `#!/bin/sh
printf 'OLD_JOURNAL_HEAD %0900d\n' 0
i=1
while [ "$i" -le 50 ]; do
  printf '2026-12-11T16:00:00+0000 host unit[1]: line-%04d %0800d\n' "$i" 0
  i=$((i + 1))
done
printf 'NEWEST_JOURNAL_TAIL\n'
`
	if err := os.WriteFile(filepath.Join(bin, "journalctl"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	cfg := config{AllowedServices: map[string]bool{"nginx": true}}
	for _, req := range []diagnosticRequest{
		{Tool: "recent_logs", Service: "nginx"},
		{Tool: "oom_events"},
	} {
		ok, out := inspect(cfg, req)
		if !ok {
			t.Fatalf("%s with >32KiB output failed: %q", req.Tool, out)
		}
		if utf16Len(out) > maxDiagnosticResultContentChars {
			t.Fatalf("%s utf16Len = %d > %d", req.Tool, utf16Len(out), maxDiagnosticResultContentChars)
		}
		if strings.Contains(out, "OLD_JOURNAL_HEAD") {
			t.Fatalf("%s did not trim oldest head", req.Tool)
		}
		if !strings.Contains(out, "line-0050") || !strings.HasSuffix(out, "NEWEST_JOURNAL_TAIL\n") {
			t.Fatalf("%s did not preserve newest tail", req.Tool)
		}
	}
}
