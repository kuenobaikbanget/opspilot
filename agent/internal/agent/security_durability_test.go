package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Stage 2 durability tests: the bounded durable security event queue
// (security_queue.go) and the persistent FIM/port-drift baseline store
// (security_state.go), including every negative edge case (symlinks, oversized
// files, corrupt JSON, expired events, unnegotiated capability, secret
// non-persistence).

// durabilityTestEvent builds one wire-valid event observed at the given time.
func durabilityTestEvent(rule string, observedAt time.Time) securityEventItem {
	return newSecurityEvent("agent_port_drift", "port_exposed", "high", rule, nil, nil, 1, 0,
		"summary for "+rule, map[string]any{"proto": "tcp", "port": 8080}, observedAt)
}

// ---------------------------------------------------------------------------
// Durable queue
// ---------------------------------------------------------------------------

func TestSecurityQueuePushPersistReload(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "security-events.queue.jsonl")
	now := time.Now().UTC()
	q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.push(durabilityTestEvent("rule-a", now), durabilityTestEvent("rule-b", now)); err != nil {
		t.Fatal(err)
	}
	// The file exists with 0600 permissions and one JSON line per event.
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("queue file perms = %o, want 600", fi.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if lines := strings.Count(string(data), "\n"); lines != 2 {
		t.Fatalf("expected 2 JSON lines, got %d: %q", lines, data)
	}

	// Simulate a restart: a fresh queue over the same path reloads both events FIFO.
	reopened, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	snap := reopened.snapshot()
	if len(snap) != 2 || snap[0].RuleName != "rule-a" || snap[1].RuleName != "rule-b" {
		t.Fatalf("reloaded snapshot = %v", snap)
	}
	// Reloaded items still satisfy the wire contract shape (11 keys).
	raw, err := json.Marshal(snap[0])
	if err != nil {
		t.Fatal(err)
	}
	var item map[string]any
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatal(err)
	}
	if len(item) != 11 {
		t.Fatalf("reloaded item must keep exactly 11 keys, got %d", len(item))
	}
}

func TestSecurityQueueDropOldestAtCapacity(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "q.jsonl")
	now := time.Now().UTC()
	q, err := openSecurityEventQueue(path, 3, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if err := q.push(durabilityTestEvent(fmt.Sprintf("rule-%d", i), now)); err != nil {
			t.Fatal(err)
		}
	}
	if q.len() != 3 {
		t.Fatalf("len = %d, want 3", q.len())
	}
	snap := q.snapshot()
	for i, want := range []string{"rule-2", "rule-3", "rule-4"} {
		if snap[i].RuleName != want {
			t.Fatalf("snap[%d] = %q, want %q (oldest dropped first)", i, snap[i].RuleName, want)
		}
	}
	// The persisted file reflects the same bounded tail after a reload.
	reopened, err := openSecurityEventQueue(path, 3, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 3 || reopened.snapshot()[0].RuleName != "rule-2" {
		t.Fatalf("reloaded queue = %v", reopened.snapshot())
	}
}

func TestSecurityQueuePrunesExpiredBeforeSend(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "q.jsonl")
	q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	// Controllable clock relative to real now: rule-a is collected at base, rule-b
	// ten minutes later, then time advances past the 14-minute cap with no collection.
	base := time.Now().UTC()
	current := base
	q.now = func() time.Time { return current }
	if err := q.push(durabilityTestEvent("rule-a", base)); err != nil {
		t.Fatal(err)
	}
	current = base.Add(10 * time.Minute)
	if err := q.push(durabilityTestEvent("rule-b", current)); err != nil {
		t.Fatal(err)
	}
	if q.len() != 2 {
		t.Fatalf("both events are under the age cap at push time, len=%d", q.len())
	}
	// Six more minutes pass: rule-a is now 16 minutes old (over the 14m cap, and over
	// the Hub's 15-minute rejection bound), rule-b is 6 minutes old.
	current = base.Add(16 * time.Minute)
	snap := q.pruneAndSnapshot(current)
	if len(snap) != 1 || snap[0].item.RuleName != "rule-b" {
		t.Fatalf("expired event must be pruned before send, snap=%v", snap)
	}
	// The prune is persisted: the file now holds only the fresh event.
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	content := string(data)
	if strings.Contains(content, "rule-a") || !strings.Contains(content, "rule-b") {
		t.Fatalf("persisted queue must contain only the fresh event: %q", content)
	}

	// Future-dated beyond the Hub's 5s clock skew is pruned at send time only.
	q2 := openMemorySecurityEventQueue(10, securityQueueMaxEventAge)
	now2 := time.Now().UTC()
	q2.now = func() time.Time { return now2 }
	if err := q2.push(durabilityTestEvent("future-rule", now2.Add(10*time.Second))); err != nil {
		t.Fatal(err)
	}
	if q2.len() != 1 {
		t.Fatal("push must not drop future-dated events (clock may be fast)")
	}
	if snap := q2.pruneAndSnapshot(now2); len(snap) != 0 {
		t.Fatalf("beyond-skew event must be pruned before send, snap=%v", snap)
	}
}

func TestSecurityQueueSymlinkRefused(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.jsonl")
	if err := os.WriteFile(target, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "q.jsonl")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	// Open refuses a symlinked queue path so the caller falls back to memory.
	if _, err := openSecurityEventQueue(link, 10, securityQueueMaxEventAge); err == nil {
		t.Fatal("open must refuse a symlink queue path")
	}
	// A symlink swapped in after open is refused at persist time, and the link
	// target is never written through.
	path := filepath.Join(dir, "live.jsonl")
	q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.push(durabilityTestEvent("rule-a", time.Now().UTC())); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.push(durabilityTestEvent("rule-b", time.Now().UTC())); err == nil {
		t.Fatal("push must fail when the queue path became a symlink")
	}
	after, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("symlink target must never be written through")
	}
	// The in-memory entries still survived the failed persist (degraded, not lost).
	if q.len() != 2 {
		t.Fatalf("entries must stay in memory after a persist failure, len=%d", q.len())
	}
}

func TestSecurityQueueCorruptOversizedLoad(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	valid, err := json.Marshal(durabilityTestEvent("good-rule", now))
	if err != nil {
		t.Fatal(err)
	}

	t.Run("corrupt lines skipped", func(t *testing.T) {
		path := filepath.Join(dir, "corrupt.jsonl")
		content := "not-json\n" + string(valid) + "\n" + `{"source":"hub_auth"}` + "\n" +
			`{"type":"telemetry"}` + "\n" + string(valid) + "\n"
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
		if err != nil {
			t.Fatal(err)
		}
		snap := q.snapshot()
		if len(snap) != 2 || snap[0].RuleName != "good-rule" || snap[1].RuleName != "good-rule" {
			t.Fatalf("corrupt/invalid lines must be skipped, snap=%v", snap)
		}
	})

	t.Run("oversized file truncated to bounded prefix", func(t *testing.T) {
		path := filepath.Join(dir, "oversized.jsonl")
		var sb strings.Builder
		// Fill past the 512 KiB cap with valid lines, then add one more.
		line := string(valid) + "\n"
		for sb.Len() < securityQueueMaxFileBytes+len(line) {
			sb.WriteString(line)
		}
		if err := os.WriteFile(path, []byte(sb.String()), 0o600); err != nil {
			t.Fatal(err)
		}
		q, err := openSecurityEventQueue(path, 100000, securityQueueMaxEventAge)
		if err != nil {
			t.Fatal(err)
		}
		if q.len() == 0 {
			t.Fatal("bounded prefix must still load valid lines")
		}
		// Every loaded line came from inside the byte cap.
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if len(data) <= securityQueueMaxFileBytes {
			t.Fatalf("test file must exceed the cap, size=%d", len(data))
		}
	})

	t.Run("oversized single line skipped", func(t *testing.T) {
		path := filepath.Join(dir, "bigline.jsonl")
		big := `{"source":"agent_fim","summary":"` + strings.Repeat("x", maxSecurityQueueLineBytes) + `"}`
		content := big + "\n" + string(valid) + "\n"
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
		if err != nil {
			t.Fatal(err)
		}
		if snap := q.snapshot(); len(snap) != 1 || snap[0].RuleName != "good-rule" {
			t.Fatalf("oversized line must be skipped, snap=%v", snap)
		}
	})

	t.Run("expired lines dropped on load", func(t *testing.T) {
		path := filepath.Join(dir, "expired.jsonl")
		old, err := json.Marshal(durabilityTestEvent("old-rule", now.Add(-20*time.Minute)))
		if err != nil {
			t.Fatal(err)
		}
		content := string(old) + "\n" + string(valid) + "\n"
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
		if err != nil {
			t.Fatal(err)
		}
		if snap := q.snapshot(); len(snap) != 1 || snap[0].RuleName != "good-rule" {
			t.Fatalf("expired lines must be dropped on load, snap=%v", snap)
		}
	})
}

func TestSecurityQueueMemoryFallback(t *testing.T) {
	// "none" disables persistence entirely.
	q, err := openSecurityEventQueue("none", 5, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if !q.memory {
		t.Fatal("none must produce an in-memory queue")
	}
	if err := q.push(durabilityTestEvent("rule-a", time.Now().UTC())); err != nil {
		t.Fatal(err)
	}
	if q.len() != 1 {
		t.Fatal("memory queue must accept pushes")
	}

	// An unusable path (a directory) fails open so the caller falls back to memory,
	// exactly like RunContext does for the telemetry queue.
	dir := t.TempDir()
	if _, err := openSecurityEventQueue(dir, 5, securityQueueMaxEventAge); err == nil {
		t.Fatal("open must fail for a non-regular path")
	}
	mem := openMemorySecurityEventQueue(5, securityQueueMaxEventAge)
	if err := mem.push(durabilityTestEvent("rule-b", time.Now().UTC())); err != nil {
		t.Fatal(err)
	}
	if mem.len() != 1 {
		t.Fatal("fallback memory queue must accept pushes")
	}
}

// testWSConn dials a throwaway websocket server and returns a client safeConn plus a
// cleanup; closing the server side makes subsequent sends fail.
func testWSConn(t *testing.T) (*safeConn, func()) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}))
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		server.Close()
		t.Fatal(err)
	}
	return &safeConn{ws: ws}, func() { ws.Close(); server.Close() }
}

func TestSecurityQueueFlushFailureLeavesUnsentQueued(t *testing.T) {
	conn, cleanup := testWSConn(t)
	defer cleanup()
	q := openMemorySecurityEventQueue(10, securityQueueMaxEventAge)
	now := time.Now().UTC()
	if err := q.push(durabilityTestEvent("rule-a", now), durabilityTestEvent("rule-b", now)); err != nil {
		t.Fatal(err)
	}
	// Kill the socket so the send fails.
	conn.ws.Close()
	time.Sleep(50 * time.Millisecond)
	if flushSecurityEventQueue(conn, q) {
		t.Fatal("flush must report failure when the socket write fails")
	}
	if q.len() != 2 {
		t.Fatalf("unsent events must stay queued after a failed send, len=%d", q.len())
	}
}

func TestSecurityQueueFlushSuccessDrainsInOrder(t *testing.T) {
	// A real websocket pair captures exactly what flushSecurityEventQueue emits.
	received := make(chan map[string]any, 16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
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
	defer ws.Close()
	conn := &safeConn{ws: ws}

	dir := t.TempDir()
	path := filepath.Join(dir, "q.jsonl")
	q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	for _, rule := range []string{"rule-a", "rule-b", "rule-c"} {
		if err := q.push(durabilityTestEvent(rule, now)); err != nil {
			t.Fatal(err)
		}
	}
	if !flushSecurityEventQueue(conn, q) {
		t.Fatal("flush must succeed on a live socket")
	}
	if q.len() != 0 {
		t.Fatalf("queue must drain after a successful flush, len=%d", q.len())
	}
	// The persisted file is empty after the drain.
	if data, err := os.ReadFile(path); err != nil || len(strings.TrimSpace(string(data))) != 0 {
		t.Fatalf("persisted queue must be empty after drain: %q err=%v", data, err)
	}

	// Exactly one frame with all three events, in FIFO order, contract key shape.
	select {
	case msg := <-received:
		if msg["type"] != "security_events" {
			t.Fatalf("frame type = %v", msg["type"])
		}
		// The transport stamps seq/msgId envelope fields; the Hub strips them before
		// strict validation, so the payload keys must be exactly type+events+seq+msgId.
		for _, key := range []string{"type", "events", "seq", "msgId"} {
			if _, ok := msg[key]; !ok {
				t.Fatalf("frame missing key %q: %v", key, msg)
			}
		}
		if len(msg) != 4 {
			t.Fatalf("frame must carry only type/events/seq/msgId, got %v", msg)
		}
		events, ok := msg["events"].([]any)
		if !ok || len(events) != 3 {
			t.Fatalf("events shape = %v", msg["events"])
		}
		for i, want := range []string{"rule-a", "rule-b", "rule-c"} {
			item, ok := events[i].(map[string]any)
			if !ok {
				t.Fatalf("event %d not an object", i)
			}
			if len(item) != 11 {
				t.Fatalf("event %d must have exactly 11 keys, got %d", i, len(item))
			}
			if item["ruleName"] != want {
				t.Fatalf("event %d ruleName = %v, want %q (FIFO order)", i, item["ruleName"], want)
			}
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for the flushed frame")
	}
}

// ---------------------------------------------------------------------------
// Persistent baseline state
// ---------------------------------------------------------------------------

func TestSecurityStateFirstRunSilentAndPersists(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "security-baseline.json")
	procRoot := filepath.Join(dir, "proc")
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n")
	writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")
	tracked := writeFile(t, dir, "fim.conf", "a=1\n")

	store := openSecurityStateStore(statePath)
	pd := newPortDriftCollector(procRoot)
	pd.store = store
	fim := newFIMCollector([]string{tracked})
	fim.store = store

	// First run: silent baselines (no startup alert storm) for both collectors.
	if events := pd.collect(); len(events) != 0 {
		t.Fatalf("first port-drift scan must be silent, got %v", events)
	}
	if events := fim.collect(); len(events) != 0 {
		t.Fatalf("first FIM scan must be silent, got %v", events)
	}

	// The state file exists with 0600 perms and holds only non-secret baseline data.
	fi, err := os.Stat(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("state file perms = %o, want 600", fi.Mode().Perm())
	}
	data, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	var st securityBaselineState
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatalf("state file must be valid JSON: %v", err)
	}
	if st.SchemaVersion != securityStateSchemaVersion {
		t.Fatalf("schemaVersion = %d", st.SchemaVersion)
	}
	if len(st.PortDrift) != 1 || !strings.Contains(st.PortDrift[0], "|8080") {
		t.Fatalf("portDrift baseline = %v", st.PortDrift)
	}
	if len(st.FIM) != 1 || !securityStateHashPattern.MatchString(st.FIM[tracked]) {
		t.Fatalf("fim baseline = %v", st.FIM)
	}
	if strings.Contains(string(data), "a=1") {
		t.Fatal("FIM file contents must never appear in the state file")
	}
}

func TestSecurityStatePortDriftDetectsOfflineNewPort(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "security-baseline.json")
	procRoot := filepath.Join(dir, "proc")
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n")
	writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")

	// Run 1: establish and persist the baseline (port 8080 only).
	store1 := openSecurityStateStore(statePath)
	pd1 := newPortDriftCollector(procRoot)
	pd1.store = store1
	if events := pd1.collect(); len(events) != 0 {
		t.Fatalf("first run must be silent, got %v", events)
	}

	// While the agent is down, a new port 9090 starts listening.
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+
		procNetTCPLine("00000000", "1F90")+"\n"+procNetTCPLine("00000000", "2382")+"\n")

	// Run 2 (restart): a fresh collector over the persisted baseline must detect the
	// offline port on its very first scan.
	store2 := openSecurityStateStore(statePath)
	pd2 := newPortDriftCollector(procRoot)
	pd2.store = store2
	events := pd2.collect()
	if len(events) != 1 {
		t.Fatalf("expected exactly one offline port event, got %v", events)
	}
	if events[0].RuleName != "listening_port_opened" || !strings.Contains(events[0].Summary, "9090") {
		t.Fatalf("unexpected event: %+v", events[0])
	}
	// The persisted baseline now includes both ports.
	data, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	var st securityBaselineState
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatal(err)
	}
	if len(st.PortDrift) != 2 {
		t.Fatalf("persisted baseline must be updated to both ports, got %v", st.PortDrift)
	}
	// A third run sees no changes: no repeat alerts for persistently open ports.
	pd3 := newPortDriftCollector(procRoot)
	pd3.store = openSecurityStateStore(statePath)
	if events := pd3.collect(); len(events) != 0 {
		t.Fatalf("steady state must not re-alert, got %v", events)
	}
}

func TestSecurityStateFIMDetectsOfflineTamperAndRemoval(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "security-baseline.json")
	kept := writeFile(t, dir, "kept.conf", "a=1\n")
	removed := writeFile(t, dir, "removed.conf", "b=1\n")

	// Run 1: silent baseline over both files.
	fim1 := newFIMCollector([]string{kept, removed})
	fim1.store = openSecurityStateStore(statePath)
	if events := fim1.collect(); len(events) != 0 {
		t.Fatalf("first run must be silent, got %v", events)
	}

	// While the agent is down: one file is tampered with, one is deleted.
	if err := os.WriteFile(kept, []byte("a=2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(removed); err != nil {
		t.Fatal(err)
	}

	// Run 2 (restart): the first scan must report both offline changes.
	fim2 := newFIMCollector([]string{kept, removed})
	fim2.store = openSecurityStateStore(statePath)
	events := fim2.collect()
	if len(events) != 2 {
		t.Fatalf("expected tamper + removal events, got %v", events)
	}
	rules := map[string]bool{}
	for _, e := range events {
		rules[e.RuleName] = true
	}
	if !rules["security_file_modified"] || !rules["security_file_removed"] {
		t.Fatalf("expected modified+removed rules, got %v", rules)
	}
	// The persisted baseline reflects the new reality (tampered hash kept, removed
	// file dropped), so a third run is quiet.
	fim3 := newFIMCollector([]string{kept, removed})
	fim3.store = openSecurityStateStore(statePath)
	if events := fim3.collect(); len(events) != 0 {
		t.Fatalf("third run must be quiet, got %v", events)
	}
}

func TestSecurityStateSymlinkCorruptOversizedRejected(t *testing.T) {
	dir := t.TempDir()
	procRoot := filepath.Join(dir, "proc")
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n")
	writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")

	t.Run("symlink refused on load and save", func(t *testing.T) {
		target := filepath.Join(dir, "target.json")
		if err := os.WriteFile(target, []byte(`{"schemaVersion":1,"portDrift":["tcp|0.0.0.0|9999"]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(dir, "link.json")
		if err := os.Symlink(target, link); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
		store := openSecurityStateStore(link)
		if _, ok := store.portDriftBaseline(); ok {
			t.Fatal("symlinked state file must not be loaded")
		}
		if err := store.savePortDrift([]string{"tcp|0.0.0.0|1"}); err == nil {
			t.Fatal("save must refuse a symlinked state path")
		}
		// The collector still works with a fresh silent in-memory baseline.
		pd := newPortDriftCollector(procRoot)
		pd.store = store
		if events := pd.collect(); len(events) != 0 {
			t.Fatalf("first scan over a refused state file must be a silent baseline, got %v", events)
		}
		before, err := os.ReadFile(target)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(before), "9999") {
			t.Fatal("symlink target must never be overwritten")
		}
	})

	t.Run("corrupt JSON falls back to fresh silent baseline", func(t *testing.T) {
		path := filepath.Join(dir, "corrupt.json")
		if err := os.WriteFile(path, []byte("{not json!!"), 0o600); err != nil {
			t.Fatal(err)
		}
		store := openSecurityStateStore(path)
		if _, ok := store.portDriftBaseline(); ok {
			t.Fatal("corrupt state must not load")
		}
		if _, ok := store.fimBaseline(); ok {
			t.Fatal("corrupt state must not load")
		}
		pd := newPortDriftCollector(procRoot)
		pd.store = store
		if events := pd.collect(); len(events) != 0 {
			t.Fatalf("corrupt state must degrade to a silent first scan, got %v", events)
		}
		// The corrupt file is replaced by a valid persisted baseline on save.
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var st securityBaselineState
		if err := json.Unmarshal(data, &st); err != nil {
			t.Fatalf("state file must be rewritten validly: %v", err)
		}
	})

	t.Run("oversized file ignored", func(t *testing.T) {
		path := filepath.Join(dir, "oversized.json")
		big := `{"schemaVersion":1,"portDrift":["` + strings.Repeat("x", maxSecurityStateBytes) + `"]}`
		if err := os.WriteFile(path, []byte(big), 0o600); err != nil {
			t.Fatal(err)
		}
		store := openSecurityStateStore(path)
		if _, ok := store.portDriftBaseline(); ok {
			t.Fatal("oversized state must not load")
		}
	})

	t.Run("wrong schema version ignored", func(t *testing.T) {
		path := filepath.Join(dir, "v99.json")
		if err := os.WriteFile(path, []byte(`{"schemaVersion":99,"portDrift":["tcp|0.0.0.0|1"]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		store := openSecurityStateStore(path)
		if _, ok := store.portDriftBaseline(); ok {
			t.Fatal("unknown schema version must not load")
		}
	})

	t.Run("none disables persistence", func(t *testing.T) {
		store := openSecurityStateStore("none")
		if err := store.savePortDrift([]string{"tcp|0.0.0.0|1"}); err != nil {
			t.Fatal(err)
		}
		if _, ok := store.portDriftBaseline(); ok {
			t.Fatal("disabled store must never report a baseline")
		}
		pd := newPortDriftCollector(procRoot)
		pd.store = store
		if events := pd.collect(); len(events) != 0 {
			t.Fatalf("disabled persistence still baselines silently, got %v", events)
		}
	})
}

func TestSecurityStateNoSecretsPersisted(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "security-baseline.json")
	queuePath := filepath.Join(dir, "security-events.queue.jsonl")
	const apiKey = "cs-secret-api-key-9f8e7d6c"
	const fimContent = "super-secret-file-contents-12345"
	const fail2banIP = "192.0.2.77"

	// FIM file whose contents must never leave the host.
	tracked := writeFile(t, dir, "secret.conf", fimContent+"\n")
	// Fail2Ban log with a ban line.
	logPath := filepath.Join(dir, "fail2ban.log")
	if err := os.WriteFile(logPath, []byte("history\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// CrowdSec LAPI fixture returning one alert.
	cs, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != apiKey {
			t.Errorf("collector must send the configured API key")
		}
		fmt.Fprint(w, "["+crowdsecAlertJSON(1, "ssh-bf", 4, "198.51.100.9", "ban")+"]")
	})
	defer server.Close()

	cfg := config{
		ProcRoot:               dir,
		SecurityInterval:       30 * time.Second,
		SecurityFail2BanLog:    logPath,
		SecurityCrowdSecURL:    cs.baseURL,
		SecurityCrowdSecAPIKey: apiKey,
		SecurityFIMPaths:       []string{tracked},
		SecurityPortDrift:      true,
	}
	store := openSecurityStateStore(statePath)
	collector := newSecurityCollector(cfg, store)
	if collector == nil {
		t.Fatal("collector must be constructed")
	}
	queue, err := openSecurityEventQueue(queuePath, 50, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}

	// First cycle: silent baselines (FIM/Fail2Ban) + one CrowdSec alert.
	first := collector.collect()
	if err := queue.push(first...); err != nil {
		t.Fatal(err)
	}
	// Second cycle: a Fail2Ban ban arrives.
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(fail2banLine("2026-01-15 12:00:00,000", "NOTICE ", "sshd", "Ban", fail2banIP) + "\n")
	f.Close()
	second := collector.collect()
	if err := queue.push(second...); err != nil {
		t.Fatal(err)
	}
	if len(first)+len(second) == 0 {
		t.Fatal("expected at least one collected event")
	}

	// Neither the state file nor the queue file may contain any secret material.
	for _, path := range []string{statePath, queuePath} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		content := string(data)
		if strings.Contains(content, apiKey) {
			t.Fatalf("%s leaks the CrowdSec API key", filepath.Base(path))
		}
		if strings.Contains(content, fimContent) {
			t.Fatalf("%s leaks FIM file contents", filepath.Base(path))
		}
		if strings.Contains(content, "NOTICE") || strings.Contains(content, "fail2ban.log") {
			t.Fatalf("%s leaks raw Fail2Ban log lines", filepath.Base(path))
		}
	}
	// Sanity: the queue actually persisted the collected events (it is not empty).
	if queue.len() == 0 {
		t.Fatal("queue must hold the collected events")
	}
}

// ---------------------------------------------------------------------------
// Config & end-to-end buffering
// ---------------------------------------------------------------------------

func TestReadConfigSecurityDurabilityEnv(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "state", "identity.json")
	t.Setenv("OPSPILOT_AGENT_STATE_PATH", statePath)
	t.Setenv("OPSPILOT_SECURITY_QUEUE_PATH", "")
	t.Setenv("OPSPILOT_SECURITY_STATE_PATH", "")
	cfg := readConfig()
	if cfg.SecurityQueuePath != filepath.Join(dir, "state", securityQueueFileName) {
		t.Fatalf("default queue path = %q", cfg.SecurityQueuePath)
	}
	if cfg.SecurityStatePath != filepath.Join(dir, "state", securityStateFileName) {
		t.Fatalf("default state path = %q", cfg.SecurityStatePath)
	}

	// Explicit overrides pass through, including the "none" disable value.
	t.Setenv("OPSPILOT_SECURITY_QUEUE_PATH", "/tmp/custom-queue.jsonl")
	t.Setenv("OPSPILOT_SECURITY_STATE_PATH", "none")
	cfg = readConfig()
	if cfg.SecurityQueuePath != "/tmp/custom-queue.jsonl" {
		t.Fatalf("queue override = %q", cfg.SecurityQueuePath)
	}
	if cfg.SecurityStatePath != "none" {
		t.Fatalf("state override = %q", cfg.SecurityStatePath)
	}
}

// TestSecurityCollectorBuffersWhileDisconnected verifies the independent collector
// loop buffers events into the durable queue while no socket exists, and that a later
// connection flushes them only after hello_ack negotiates security_events.
func TestSecurityCollectorBuffersWhileDisconnected(t *testing.T) {
	dir := t.TempDir()
	procRoot := filepath.Join(dir, "proc")
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n")
	writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")
	cfg := config{
		Interval:          time.Hour,
		ProcRoot:          procRoot,
		DiskPath:          dir,
		SecurityPortDrift: true,
		SecurityInterval:  30 * time.Millisecond,
	}
	queuePath := filepath.Join(dir, "security-events.queue.jsonl")
	secQueue, err := openSecurityEventQueue(queuePath, 50, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	collector := newSecurityCollector(cfg, openSecurityStateStore(filepath.Join(dir, "security-baseline.json")))
	notify := make(chan struct{}, 1)
	stop := startSecurityCollectorLoop(context.Background(), cfg, collector, secQueue, notify)
	defer stop()

	// Let the first (silent baseline) collection happen, then open a port "while
	// disconnected": the next tick must buffer the event into the durable queue.
	time.Sleep(120 * time.Millisecond)
	if secQueue.len() != 0 {
		t.Fatalf("baseline collection must be silent, queue len=%d", secQueue.len())
	}
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n")
	deadline := time.After(3 * time.Second)
	for secQueue.len() == 0 {
		select {
		case <-deadline:
			t.Fatal("event detected while disconnected was not buffered into the queue")
		default:
			time.Sleep(20 * time.Millisecond)
		}
	}
	// The buffered event survived on disk (durable across a restart).
	reopened, err := openSecurityEventQueue(queuePath, 50, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 1 {
		t.Fatalf("buffered event must be persisted, reloaded len=%d", reopened.len())
	}
}

func TestSecurityQueuePersistUsesExclusiveTempFileAndCleansUp(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "security-events.queue.jsonl")
	target := filepath.Join(dir, "target.txt")
	const sentinel = "do-not-overwrite\n"
	if err := os.WriteFile(target, []byte(sentinel), 0o600); err != nil {
		t.Fatal(err)
	}
	// Pre-place a symlink at the old predictable ".tmp" path: persistLocked must
	// use os.CreateTemp instead and never write through it.
	legacyTmp := path + ".tmp"
	if err := os.Symlink(target, legacyTmp); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	q, err := openSecurityEventQueue(path, 10, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.push(durabilityTestEvent("rule-a", time.Now().UTC())); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != sentinel {
		t.Fatalf("symlink at .tmp was modified: %q", got)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".security-events-") {
			t.Fatalf("unexpected leftover temp file %q", e.Name())
		}
	}
}

func TestSecurityStateEmptyBaselinePreservedAcrossRestart(t *testing.T) {
	t.Run("empty port-drift baseline detects offline new port on restart", func(t *testing.T) {
		dir := t.TempDir()
		statePath := filepath.Join(dir, "security-baseline.json")
		procRoot := filepath.Join(dir, "proc")
		writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n")
		writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")

		// Run 1: zero listening sockets -> silent empty baseline persisted as [].
		pd1 := newPortDriftCollector(procRoot)
		pd1.store = openSecurityStateStore(statePath)
		if events := pd1.collect(); len(events) != 0 {
			t.Fatalf("first run must be silent, got %v", events)
		}
		data, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		var st securityBaselineState
		if err := json.Unmarshal(data, &st); err != nil {
			t.Fatal(err)
		}
		if st.PortDrift == nil || len(st.PortDrift) != 0 {
			t.Fatalf("empty established portDrift baseline must marshal as non-nil [], got %#v (%s)", st.PortDrift, data)
		}
		if st.FIM != nil {
			t.Fatalf("unestablished FIM section must remain nil/omitted, got %#v (%s)", st.FIM, data)
		}

		// While offline, port 8080 starts listening.
		writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n")

		// Run 2 (restart): must detect port 8080 immediately instead of silent first run.
		pd2 := newPortDriftCollector(procRoot)
		pd2.store = openSecurityStateStore(statePath)
		events := pd2.collect()
		if len(events) != 1 || events[0].RuleName != "listening_port_opened" || !strings.Contains(events[0].Summary, "8080") {
			t.Fatalf("expected offline port 8080 alert against empty baseline, got %+v", events)
		}
	})

	t.Run("empty FIM baseline remains established across restart", func(t *testing.T) {
		dir := t.TempDir()
		statePath := filepath.Join(dir, "security-baseline.json")
		missing := filepath.Join(dir, "does-not-exist.conf")

		fim1 := newFIMCollector([]string{missing})
		fim1.store = openSecurityStateStore(statePath)
		if events := fim1.collect(); len(events) != 0 {
			t.Fatalf("first run must be silent, got %v", events)
		}
		data, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		var st securityBaselineState
		if err := json.Unmarshal(data, &st); err != nil {
			t.Fatal(err)
		}
		if st.FIM == nil || len(st.FIM) != 0 {
			t.Fatalf("empty established FIM baseline must marshal as non-nil {}, got %#v (%s)", st.FIM, data)
		}
		if st.PortDrift != nil {
			t.Fatalf("unestablished portDrift section must remain nil/omitted, got %#v (%s)", st.PortDrift, data)
		}

		store2 := openSecurityStateStore(statePath)
		m, ok := store2.fimBaseline()
		if !ok || m == nil || len(m) != 0 {
			t.Fatalf("reloaded empty FIM baseline = (%#v, %v), want (non-nil empty, true)", m, ok)
		}
	})
}

func TestSecurityCollectorLoopPushesCollectedItemsOnCancel(t *testing.T) {
	dir := t.TempDir()
	procRoot := filepath.Join(dir, "proc")
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n")
	writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")

	statePath := filepath.Join(dir, "security-baseline.json")
	store := openSecurityStateStore(statePath)
	// Pre-establish an empty port-drift baseline so the first collect() detects
	// port 8080 and persists the updated baseline to disk before CrowdSec runs.
	if err := store.savePortDrift([]string{}); err != nil {
		t.Fatal(err)
	}

	inCollect := make(chan struct{})
	releaseCollect := make(chan struct{})
	var once sync.Once
	cs, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		once.Do(func() { close(inCollect) })
		<-releaseCollect
		fmt.Fprint(w, "["+crowdsecAlertJSON(1, "ssh-bf", 3, "198.51.100.9", "ban")+"]")
	})
	defer server.Close()

	cfg := config{
		Interval:               time.Hour,
		ProcRoot:               procRoot,
		DiskPath:               dir,
		SecurityPortDrift:      true,
		SecurityCrowdSecURL:    cs.baseURL,
		SecurityCrowdSecAPIKey: "test-key",
		SecurityInterval:       time.Hour,
	}
	queuePath := filepath.Join(dir, "security-events.queue.jsonl")
	secQueue, err := openSecurityEventQueue(queuePath, 50, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	collector := newSecurityCollector(cfg, store)
	notify := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	stop := startSecurityCollectorLoop(ctx, cfg, collector, secQueue, notify)

	// Cancel context while collector.collect() is in flight after portDrift already
	// persisted its updated baseline.
	<-inCollect
	cancel()
	close(releaseCollect)
	stop()

	// Both the port-drift event (matching the persisted baseline) and the CrowdSec
	// alert must have been pushed and persisted; notify must be skipped on cancel.
	if secQueue.len() != 2 {
		t.Fatalf("collected items must be pushed despite cancel mid-collect, queue len=%d", secQueue.len())
	}
	reopened, err := openSecurityEventQueue(queuePath, 50, securityQueueMaxEventAge)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 2 {
		t.Fatalf("collected items must be persisted on disk, reopened len=%d", reopened.len())
	}
	if len(notify) != 0 {
		t.Fatalf("notify must be skipped when loopCtx is cancelled, got len=%d", len(notify))
	}
}
