package agent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func staticQuery(stdout, stderr string, err error) commandQuery {
	return func(context.Context, ...string) (string, string, error) {
		return stdout, stderr, err
	}
}

func TestParseDockerPsStatesAndNames(t *testing.T) {
	out := "web\trunning\tUp 2 hours\ndb\texited\tExited (0) 3 days ago\ncache\tdead\tDead\nweird\tpaused\tPaused\n" +
		"--bad-name\trunning\tUp\nweb\trunning\tduplicate\nno-tabs-here\n" + "c" + strings.Repeat("x", 128) + "\trunning\tUp\n"
	entries := parseDockerPs(out)
	states := map[string]string{}
	for _, e := range entries {
		states[e.Name] = e.State
		if e.Runtime != "docker" {
			t.Fatalf("unexpected runtime %q", e.Runtime)
		}
	}
	want := map[string]string{"web": "running", "db": "stopped", "cache": "failed", "weird": "stopped"}
	if len(states) != len(want) {
		t.Fatalf("got %d entries %v; want %d", len(entries), states, len(want))
	}
	for name, state := range want {
		if states[name] != state {
			t.Fatalf("container %s: got %q want %q", name, states[name], state)
		}
	}
}

func TestParseDockerPsCapsItems(t *testing.T) {
	var b strings.Builder
	for i := range 200 {
		b.WriteString("ctr-")
		b.WriteString(strconv.Itoa(i))
		b.WriteString("\trunning\tUp\n")
	}
	if got := len(parseDockerPs(b.String())); got != maxWorkloadEntries {
		t.Fatalf("got %d entries; want cap %d", got, maxWorkloadEntries)
	}
}

func TestParseDockerStatsResources(t *testing.T) {
	entries := parseDockerPs("web\trunning\tUp\ndb\texited\tExited\n")
	applyDockerStats(entries, "web\t0.50%\t1.5MiB / 7.9GiB\ndb\t0.00%\t0B / 0B\nghost\t9%\t9GiB\n")
	var web, db *workloadEntry
	for i := range entries {
		switch entries[i].Name {
		case "web":
			web = &entries[i]
		case "db":
			db = &entries[i]
		}
	}
	if web == nil || web.CPUPerc == nil || *web.CPUPerc != 0.5 {
		t.Fatalf("web cpu: %+v", web)
	}
	if web.MemoryBytes == nil || *web.MemoryBytes != 1572864 {
		t.Fatalf("web mem: %+v want 1572864", web)
	}
	if db == nil || db.CPUPerc == nil || *db.CPUPerc != 0 || db.MemoryBytes == nil || *db.MemoryBytes != 0 {
		t.Fatalf("db stats: %+v", db)
	}
}

func TestParseDockerResourceRejectsGarbage(t *testing.T) {
	for _, cpu := range []string{"--", "abc", "-1%", "99999%", ""} {
		if _, ok := parseDockerCPU(cpu); ok {
			t.Fatalf("accepted cpu %q", cpu)
		}
	}
	for _, mem := range []string{"--", "N/A", "1.5XiB", "-5MiB", "99999PiB", ""} {
		if _, ok := parseDockerMemory(mem); ok {
			t.Fatalf("accepted mem %q", mem)
		}
	}
	if v, ok := parseDockerMemory("2GiB / 8GiB"); !ok || v != 2<<30 {
		t.Fatalf("2GiB: got %d ok=%v", v, ok)
	}
	if v, ok := parseDockerCPU("100.25%"); !ok || v != 100.25 {
		t.Fatalf("100.25%%: got %v ok=%v", v, ok)
	}
}

func TestParseSystemdUnits(t *testing.T) {
	out := "nginx.service loaded active running nginx\n" +
		"backup@daily.service loaded inactive dead backup\n" +
		"broken.service loaded failed failed oops\n" +
		"ghost.service not-found inactive dead ghost\n" +
		"masked.service masked inactive dead masked\n" +
		"activating.service loaded activating auto activating\n" +
		"bad line\n" +
		"evil.service; rm -rf / loaded active running nope\n"
	entries := parseSystemdUnits(out)
	states := map[string]string{}
	for _, e := range entries {
		states[e.Name] = e.State
		if e.Runtime != "systemd" {
			t.Fatalf("unexpected runtime %q", e.Runtime)
		}
	}
	want := map[string]string{
		"nginx.service": "running", "backup@daily.service": "stopped", "broken.service": "failed",
		"activating.service": "unknown",
	}
	if _, ok := states["masked.service"]; ok {
		t.Fatalf("masked unit is not loaded and must not be folded into stopped: %v", states)
	}
	if _, ok := states["ghost.service"]; ok {
		t.Fatalf("not-found unit must be omitted: %v", states)
	}
	if len(states) != len(want) {
		t.Fatalf("got %v; want %v", states, want)
	}
	for name, state := range want {
		if states[name] != state {
			t.Fatalf("unit %s: got %q want %q", name, states[name], state)
		}
	}
}

func TestWorkloadsAdvertisedOnlyWhenOptedIn(t *testing.T) {
	for _, c := range advertisedCapabilities {
		if c == "workloads" {
			t.Fatal("workloads must not be in the base advertised set")
		}
	}
	off := capabilitiesFor(config{})
	if len(off) != len(advertisedCapabilities) || containsCap(off, "workloads") {
		t.Fatalf("flags off must advertise the base set only: %v", off)
	}
	for _, cfg := range []config{{WorkloadDocker: true}, {WorkloadSystemd: true}, {WorkloadDocker: true, WorkloadSystemd: true}} {
		caps := capabilitiesFor(cfg)
		if countCap(caps, "workloads") != 1 {
			t.Fatalf("one workloads advertisement expected, got %v", caps)
		}
	}
	both := capabilitiesFor(config{WorkloadDocker: true, ConfigDiffs: true})
	if strings.Join(both, ",") != "telemetry,systemd_status,diagnostics,host_signals,workloads,config_diffs" {
		t.Fatalf("workloads must be appended immediately before config_diffs: %v", both)
	}
}

func TestWorkloadsHeldUntilHelloAck(t *testing.T) {
	caps := newCapabilitySet(capabilitiesFor(config{WorkloadDocker: true})...)
	if caps.has("workloads") {
		t.Fatal("workloads must stay off until hello_ack lists it")
	}
	if !caps.has("telemetry") {
		t.Fatal("base capabilities stay on before hello_ack")
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry", "shell"}})
	if caps.has("workloads") || caps.has("shell") {
		t.Fatal("ack without workloads must not enable it, and unknown ack names must not")
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"not-a-capability", "workloads"}})
	if !caps.has("workloads") || caps.has("not-a-capability") {
		t.Fatal("ack including workloads enables it; an unknown extra name does not")
	}
	// Flags off: the name was never advertised, so an ack cannot turn it on.
	unadvertised := newCapabilitySet(capabilitiesFor(config{})...)
	unadvertised.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"workloads", "telemetry"}})
	if unadvertised.has("workloads") {
		t.Fatal("flags off must not gain workloads from hello_ack")
	}
}

func TestRunConnectionWorkloadInventoryGate(t *testing.T) {
	runCase := func(t *testing.T, cfg config, ackCaps []string, expectFrame bool) {
		t.Helper()
		received := make(chan map[string]any, 32)
		sendAck := make(chan struct{}, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer ws.Close()
			go func() {
				<-sendAck
				_ = ws.WriteJSON(helloAck{
					Type:            "hello_ack",
					ProtocolVersion: protocolVersion,
					Capabilities:    ackCaps,
				})
			}()
			for {
				var msg map[string]any
				if err := ws.ReadJSON(&msg); err != nil {
					return
				}
				received <- msg
			}
		}))
		defer server.Close()

		wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
		ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			runConnection(context.Background(), ws, cfg, nil, nil, nil)
		}()
		defer func() {
			ws.Close()
			<-done
		}()

		var helloCaps []any
		deadline := time.After(2 * time.Second)
		for helloCaps == nil {
			select {
			case msg := <-received:
				if msg["type"] == "workload_inventory" {
					t.Fatal("workload_inventory sent before hello_ack")
				}
				if msg["type"] == "hello" {
					helloCaps, _ = msg["capabilities"].([]any)
				}
			case <-deadline:
				t.Fatal("timed out waiting for hello")
			}
		}
		optedIn := cfg.WorkloadDocker || cfg.WorkloadSystemd
		if optedIn != containsAny(helloCaps, "workloads") {
			t.Fatalf("hello workloads advertisement = %v, opted in = %v, caps %v", containsAny(helloCaps, "workloads"), optedIn, helloCaps)
		}

		preAck := time.After(80 * time.Millisecond)
	preAckLoop:
		for {
			select {
			case msg := <-received:
				if msg["type"] == "workload_inventory" {
					t.Fatal("workload_inventory sent before hello_ack was delivered")
				}
			case <-preAck:
				break preAckLoop
			}
		}
		sendAck <- struct{}{}

		if expectFrame {
			postAck := time.After(15 * time.Second)
			for {
				select {
				case msg := <-received:
					if msg["type"] != "workload_inventory" {
						continue
					}
					status, _ := msg["status"].(string)
					if status != "ok" && status != "unsupported" && status != "unavailable" {
						t.Fatalf("negotiated inventory status = %q, want ok, unsupported, or unavailable", status)
					}
					return
				case <-postAck:
					t.Fatal("expected workload_inventory after hello_ack included workloads")
				}
			}
		}

		postAck := time.After(200 * time.Millisecond)
		for {
			select {
			case msg := <-received:
				if msg["type"] == "workload_inventory" {
					t.Fatal("workload_inventory sent without a negotiated workloads capability")
				}
			case <-postAck:
				return
			}
		}
	}

	base := config{Interval: time.Hour, ProcRoot: "/nonexistent-proc", DiskPath: t.TempDir()}
	t.Run("flags off", func(t *testing.T) {
		runCase(t, base, []string{"telemetry", "workloads"}, false)
	})
	t.Run("ack omits workloads", func(t *testing.T) {
		cfg := base
		cfg.WorkloadDocker = true
		runCase(t, cfg, []string{"telemetry", "systemd_status", "diagnostics"}, false)
	})
	t.Run("ack includes workloads", func(t *testing.T) {
		cfg := base
		cfg.WorkloadDocker = true
		runCase(t, cfg, []string{"telemetry", "workloads"}, true)
	})
}

func containsCap(caps []string, name string) bool {
	for _, c := range caps {
		if c == name {
			return true
		}
	}
	return false
}

func countCap(caps []string, name string) int {
	n := 0
	for _, c := range caps {
		if c == name {
			n++
		}
	}
	return n
}

func containsAny(caps []any, name string) bool {
	for _, c := range caps {
		if c == name {
			return true
		}
	}
	return false
}

func TestCollectWorkloadsDisabledByDefault(t *testing.T) {
	cfg := config{}
	called := false
	query := func(context.Context, ...string) (string, string, error) {
		called = true
		return "", "", nil
	}
	r := collectWorkloads(context.Background(), cfg, true, query, query)
	if r.Status != "disabled" || r.Reason != "" || r.Workloads != nil || called {
		t.Fatalf("disabled config must not run collectors: %+v called=%v", r, called)
	}
	if r.Type != "workload_inventory" || r.Version != 1 || r.ObservedAt == "" {
		t.Fatalf("bad frame header: %+v", r)
	}
}

func TestCollectWorkloadsUnsupportedAndUnavailable(t *testing.T) {
	notFound := staticQuery("", "", exec.ErrNotFound)
	r := collectWorkloads(context.Background(), config{WorkloadDocker: true}, true, notFound, notFound)
	if r.Status != "unsupported" || r.Reason != "docker_cli_missing" || r.Workloads != nil {
		t.Fatalf("docker cli missing: %+v", r)
	}

	denied := staticQuery("", "permission denied", errors.New("exit status 1"))
	r = collectWorkloads(context.Background(), config{WorkloadDocker: true}, true, denied, denied)
	if r.Status != "unavailable" || r.Reason != "permission_denied" {
		t.Fatalf("denied docker: %+v", r)
	}

	r = collectWorkloads(context.Background(), config{WorkloadSystemd: true}, false, notFound, notFound)
	if r.Status != "unsupported" || r.Reason != "systemd_manager_missing" {
		t.Fatalf("no systemd manager: %+v", r)
	}
}

func TestCollectWorkloadsOkWithPartialSkip(t *testing.T) {
	cfg := config{WorkloadDocker: true, WorkloadSystemd: true}
	dockerQuery := func(_ context.Context, args ...string) (string, string, error) {
		if args[1] == "ps" {
			return "web\trunning\tUp\n", "", nil
		}
		return "web\t1.25%\t64MiB / 1GiB\n", "", nil
	}
	r := collectWorkloads(context.Background(), cfg, false, dockerQuery, staticQuery("", "", exec.ErrNotFound))
	if r.Status != "ok" || len(r.Workloads) != 1 || len(r.Skipped) != 1 || r.Skipped[0] != "systemd" {
		t.Fatalf("partial ok: %+v", r)
	}
	w := r.Workloads[0]
	if w.Name != "web" || w.State != "running" || w.CPUPerc == nil || *w.CPUPerc != 1.25 ||
		w.MemoryBytes == nil || *w.MemoryBytes != 64<<20 {
		t.Fatalf("entry not enriched with stats: %+v", w)
	}
	b, err := json.Marshal(r)
	if err != nil || len(b) > workloadReportBudget {
		t.Fatalf("frame exceeds budget: %d err=%v", len(b), err)
	}
}

func TestCollectWorkloadsEmptyScanIsOk(t *testing.T) {
	r := collectWorkloads(context.Background(), config{WorkloadDocker: true}, true, staticQuery("", "", nil), staticQuery("", "", nil))
	if r.Status != "ok" || len(r.Workloads) != 0 {
		t.Fatalf("successful empty collection must be ok with no entries: %+v", r)
	}
	// workloads must be present (not omitted) so the Hub can distinguish it from failure.
	b, _ := json.Marshal(r)
	if !strings.Contains(string(b), `"workloads":[]`) {
		t.Fatalf("empty scan must serialize an empty array: %s", b)
	}
}

func TestFitWorkloadBudget(t *testing.T) {
	r := workloadInventory{Type: "workload_inventory", Version: 1, Status: "ok"}
	for i := range maxWorkloadEntries {
		cpu := 1.5
		r.Workloads = append(r.Workloads, workloadEntry{
			Name: strings.Repeat("n", 100) + string(rune('a'+i%26)), Runtime: "docker", State: "running",
			CPUPerc: &cpu, MemoryBytes: new(int64),
		})
	}
	*r.Workloads[len(r.Workloads)-1].MemoryBytes = 1 << 40
	fitWorkloadBudget(&r)
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > workloadReportBudget {
		t.Fatalf("frame still %d bytes over budget %d", len(b), workloadReportBudget)
	}
	if len(r.Workloads) == 0 {
		t.Fatal("budget fit dropped every entry")
	}
}

func TestClassifyDockerError(t *testing.T) {
	for _, tc := range []struct {
		err    error
		stderr string
		unsup  bool
		reason string
	}{
		{exec.ErrNotFound, "", true, "docker_cli_missing"},
		{errors.New("exit status 1"), "Cannot connect to the Docker daemon at unix:///var/run/docker.sock", false, "docker_daemon_unreachable"},
		{context.DeadlineExceeded, "", false, "command_timeout"},
		{errors.New("exit status 1"), "permission denied while connecting", false, "permission_denied"},
		{errors.New("exit status 1"), "weird", false, "command_failed"},
	} {
		unsup, reason := classifyDockerError(tc.err, tc.stderr)
		if unsup != tc.unsup || reason != tc.reason {
			t.Fatalf("classify(%v,%q) = %v,%q; want %v,%q", tc.err, tc.stderr, unsup, reason, tc.unsup, tc.reason)
		}
	}
}
