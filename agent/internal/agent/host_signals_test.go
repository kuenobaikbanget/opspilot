package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func writeProcFile(t *testing.T, root, name, content string) {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func testHostSignals(t *testing.T, root string) *hostSignalCollector {
	t.Helper()
	c := newHostSignalCollector(root, time.Second)
	c.osReleasePath = filepath.Join(root, "os-release")
	c.statfs = func(string) (uint64, uint64, bool) { return 0, 0, false }
	c.uname = func() (string, string, string, bool) { return "Linux", "6.8.0", "x86_64", false }
	c.now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }
	return c
}

func asMap(t *testing.T, frame any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(frame)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestHostSignalsAdvertisedAndAckGated(t *testing.T) {
	if advertisedCapabilities[len(advertisedCapabilities)-1] != "host_signals" {
		t.Fatalf("host_signals must be the last base capability: %v", advertisedCapabilities)
	}
	for _, name := range advertisedCapabilities {
		if name == "workloads" || name == "config_diffs" {
			t.Fatalf("base capabilities must keep %s out of the literal: %v", name, advertisedCapabilities)
		}
	}
	off := capabilitiesFor(config{})
	if off[len(off)-1] != "host_signals" {
		t.Fatalf("host_signals must be advertised when config diffs are off: %v", off)
	}
	on := capabilitiesFor(config{ConfigDiffs: true})
	if len(on) < 2 || on[len(on)-1] != "config_diffs" || on[len(on)-2] != "host_signals" {
		t.Fatalf("config_diffs append must stay after host_signals: %v", on)
	}
	caps := newCapabilitySet(off...)
	if caps.has("host_signals") {
		t.Fatal("unacked agent must not enable host_signals")
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry", "systemd_status", "diagnostics"}})
	if caps.has("host_signals") {
		t.Fatal("ack omitting host_signals must not enable it")
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry", "host_signals"}})
	if !caps.has("host_signals") {
		t.Fatal("negotiated host_signals must be enabled")
	}
	src, err := os.ReadFile("agent.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(src), `capability: "host_signals"`) != 1 {
		t.Fatal("host_signals task must be registered once")
	}
}

func TestHostSignalsSchedulerEmitsOnlyAfterNegotiation(t *testing.T) {
	caps := newCapabilitySet(capabilitiesFor(config{})...)
	var runs atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	tasks := []scheduledTask{{
		interval:   80 * time.Millisecond,
		capability: "host_signals",
		run: func() bool {
			runs.Add(1)
			return true
		},
	}}
	recorder := newWSRecorder(t)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runScheduler(ctx, cancel, dial(t, recorder.server), caps, tasks, nil)
	}()
	defer func() {
		cancel()
		<-done
	}()
	time.Sleep(40 * time.Millisecond)
	if runs.Load() != 0 {
		t.Fatalf("unacked agent emitted host_signals: %d", runs.Load())
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry"}})
	time.Sleep(120 * time.Millisecond)
	if runs.Load() != 0 {
		t.Fatalf("ack omitting host_signals still emitted: %d", runs.Load())
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"host_signals"}})
	deadline := time.Now().Add(500 * time.Millisecond)
	for runs.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if runs.Load() == 0 {
		t.Fatal("negotiated agent did not emit host_signals")
	}
}

func TestHostSignalsMountPercentAndRateReset(t *testing.T) {
	root := t.TempDir()
	writeProcFile(t, root, "loadavg", "0.50 0.25 0.10 1/100 10\n")
	writeProcFile(t, root, "os-release", "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04\"\n")
	writeProcFile(t, root, "self/mounts", strings.Join([]string{
		"proc /proc proc rw 0 0",
		"overlay /merged overlay rw 0 0",
		"/dev/sda1 / ext4 rw 0 0",
		"/dev/sdb1 /empty ext4 rw 0 0",
		"/dev/sdc1 /broken ext4 rw 0 0",
		"/dev/sdd1 /home/my\\040data ext4 rw 0 0",
		"",
	}, "\n"))
	writeProcFile(t, root, "net/dev", strings.Join([]string{
		"Inter-|   Receive                                                |  Transmit",
		" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
		"    lo: 100 0 0 0 0 0 0 0 50 0 0 0 0 0 0 0",
		"  eth0: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0",
		"  eth1: 5000 0 0 0 0 0 0 0 8000 0 0 0 0 0 0 0",
		"",
	}, "\n"))
	c := testHostSignals(t, root)
	c.uname = func() (string, string, string, bool) { return "Linux", "6.8.0", "x86_64", true }
	c.statfs = func(path string) (uint64, uint64, bool) {
		switch path {
		case "/":
			return 1000, 250, true
		case "/empty":
			return 0, 0, true
		case "/home/my data":
			return 400, 100, true
		default:
			return 0, 0, false
		}
	}
	first := asMap(t, c.collect())
	if first["status"] != "ok" || first["type"] != "host_signals" {
		t.Fatalf("frame: %#v", first)
	}
	for _, key := range []string{"type", "version", "observedAt", "status", "load", "os", "mounts", "interfaces"} {
		if _, ok := first[key]; !ok {
			t.Fatalf("missing %s in %#v", key, first)
		}
	}
	if len(first) != 8 {
		t.Fatalf("extra keys: %#v", first)
	}
	osInfo := first["os"].(map[string]any)
	if osInfo["distro"] != "Ubuntu 24.04" || osInfo["sysname"] != "Linux" {
		t.Fatalf("os: %#v", osInfo)
	}
	mounts := first["mounts"].([]any)
	if len(mounts) != 3 {
		t.Fatalf("mounts: %#v", mounts)
	}
	byPoint := map[string]map[string]any{}
	for _, item := range mounts {
		mount := item.(map[string]any)
		byPoint[mount["mountpoint"].(string)] = mount
	}
	if _, ok := byPoint["/proc"]; ok {
		t.Fatal("proc must be skipped")
	}
	if _, ok := byPoint["/broken"]; ok {
		t.Fatal("failed statfs must be skipped, not reported as 0 percent")
	}
	if byPoint["/"]["usedPercent"] != 25.0 {
		t.Fatalf("root percent: %#v", byPoint["/"])
	}
	if _, ok := byPoint["/empty"]; !ok || byPoint["/empty"]["usedPercent"] != nil || byPoint["/empty"]["totalBytes"] != float64(0) {
		t.Fatalf("empty mount must keep a null percent: %#v", byPoint["/empty"])
	}
	if byPoint["/home/my data"]["usedPercent"] != 25.0 {
		t.Fatalf("escaped mount: %#v", byPoint["/home/my data"])
	}
	ifaces := first["interfaces"].([]any)
	if len(ifaces) != 2 {
		t.Fatalf("interfaces: %#v", ifaces)
	}
	for _, item := range ifaces {
		iface := item.(map[string]any)
		if iface["name"] == "lo" {
			t.Fatal("lo must be skipped")
		}
		if iface["rateStatus"] != "unavailable" || iface["rxBytesPerSec"] != nil || iface["txBytesPerSec"] != nil {
			t.Fatalf("first sample must not store a zero rate: %#v", iface)
		}
	}

	c.now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 1, 0, time.UTC) }
	writeProcFile(t, root, "net/dev", strings.Join([]string{
		"  eth0: 1100 0 0 0 0 0 0 0 2050 0 0 0 0 0 0 0",
		"  eth1: 4000 0 0 0 0 0 0 0 8000 0 0 0 0 0 0 0",
		"",
	}, "\n"))
	second := asMap(t, c.collect())
	rates := map[string]map[string]any{}
	for _, item := range second["interfaces"].([]any) {
		iface := item.(map[string]any)
		rates[iface["name"].(string)] = iface
	}
	eth0 := rates["eth0"]
	if eth0["rateStatus"] != "ok" || eth0["rxBytesPerSec"] != 100.0 || eth0["txBytesPerSec"] != 50.0 {
		t.Fatalf("eth0 rate: %#v", eth0)
	}
	eth1 := rates["eth1"]
	if eth1["rateStatus"] != "unavailable" || eth1["rxBytesPerSec"] != nil || eth1["txBytesPerSec"] != nil {
		t.Fatalf("counter reset must be unavailable, not zero: %#v", eth1)
	}
	if eth1["rxBytes"] != float64(4000) || eth1["txBytes"] != float64(8000) {
		t.Fatalf("reset must keep measured counters: %#v", eth1)
	}

	c.now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 4, 0, time.UTC) }
	writeProcFile(t, root, "net/dev", "  eth0: 9999 0 0 0 0 0 0 0 9999 0 0 0 0 0 0 0\n")
	third := asMap(t, c.collect())
	gap := third["interfaces"].([]any)[0].(map[string]any)
	if gap["rateStatus"] != "unavailable" || gap["rxBytesPerSec"] != nil || gap["rxBytes"] != float64(9999) {
		t.Fatalf("gap longer than two intervals must not store a rate: %#v", gap)
	}
}

func TestHostSignalsAllProbesFailed(t *testing.T) {
	c := testHostSignals(t, t.TempDir())
	frame := asMap(t, c.collect())
	if frame["status"] != "unavailable" || frame["reason"] != "probe_failed" {
		t.Fatalf("frame: %#v", frame)
	}
	if len(frame) != 5 {
		t.Fatalf("unavailable frame must not carry subsets: %#v", frame)
	}
}

func TestHostSignalsOverflowDropsSubsets(t *testing.T) {
	root := t.TempDir()
	writeProcFile(t, root, "loadavg", "1 1 1 1/1 1\n")
	c := testHostSignals(t, root)
	previous := maxHostSignalsBytes
	maxHostSignalsBytes = 32
	t.Cleanup(func() { maxHostSignalsBytes = previous })
	frame := asMap(t, c.collect())
	if frame["status"] != "unavailable" || frame["reason"] != "output_overflow" || len(frame) != 5 {
		t.Fatalf("frame: %#v", frame)
	}
}
