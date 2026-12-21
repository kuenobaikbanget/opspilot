package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func sampleAt(ts time.Time, cpu float64) telemetry {
	return telemetry{
		Type:           "telemetry",
		Timestamp:      ts.UTC().Format(time.RFC3339),
		CPUPercent:     cpu,
		MemoryPercent:  40,
		DiskPercent:    50,
		NetworkRxBytes: uint64(cpu * 1000),
		NetworkTxBytes: uint64(cpu * 100),
		UptimeSeconds:  uint64(cpu),
		ConfigHashes:   map[string]string{},
	}
}

func TestQueueFIFOOrderAndPersistenceAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "queue.jsonl")
	q, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Truncate(time.Second)
	for i := range 5 {
		if err := q.push(sampleAt(base.Add(time.Duration(i)*15*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}
	// Simulate a restart: reopen from disk only.
	reopened, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 5 {
		t.Fatalf("expected 5 persisted entries, got %d", reopened.len())
	}
	for i := range 5 {
		got, ok := reopened.peek()
		if !ok {
			t.Fatalf("queue drained early at %d", i)
		}
		if got.CPUPercent != float64(i+1) {
			t.Fatalf("order broken at %d: cpu=%v", i, got.CPUPercent)
		}
		if err := reopened.popN(1); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := reopened.peek(); ok {
		t.Fatal("queue should be empty")
	}
	// The file must be empty after the last pop.
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) != 0 {
		t.Fatalf("queue file not truncated after drain: %q", data)
	}
	stat, err := os.Stat(path)
	if err != nil || stat.Mode().Perm() != 0o600 {
		t.Fatalf("queue file permissions: %v %v", stat, err)
	}
}

func TestQueueBoundedCapacityDropsOldest(t *testing.T) {
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	q, err := openQueue(path, 3, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Truncate(time.Second)
	for i := range 6 {
		if err := q.push(sampleAt(base.Add(time.Duration(i)*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}
	if q.len() != 3 {
		t.Fatalf("expected capacity 3, got %d", q.len())
	}
	first, _ := q.peek()
	if first.CPUPercent != 4 {
		t.Fatalf("oldest entries were not dropped first: first cpu=%v", first.CPUPercent)
	}
}

func TestQueueAgeCapDropsStaleEntries(t *testing.T) {
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	q, err := openQueue(path, 100, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := q.push(sampleAt(now.Add(-10*time.Minute), 1)); err != nil {
		t.Fatal(err)
	}
	if err := q.push(sampleAt(now, 2)); err != nil {
		t.Fatal(err)
	}
	if q.len() != 1 {
		t.Fatalf("expected age cap to drop the stale entry, got %d", q.len())
	}
	first, _ := q.peek()
	if first.CPUPercent != 2 {
		t.Fatalf("kept the wrong entry: cpu=%v", first.CPUPercent)
	}
}

func TestQueueSkipsCorruptLinesOnLoad(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "queue.jsonl")
	good, _ := json.Marshal(sampleAt(time.Now().UTC(), 7))
	content := "not json\n" + string(good) + "\n" + `{"type":"other"}` + "\n\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	q, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if q.len() != 1 {
		t.Fatalf("expected only the valid line, got %d", q.len())
	}
	got, _ := q.peek()
	if got.CPUPercent != 7 {
		t.Fatalf("wrong surviving entry: %+v", got)
	}
}

// wsRecorder is a test Hub that records telemetry frames and can drop live connections.
type wsRecorder struct {
	server   *httptest.Server
	received chan telemetry
	mu       sync.Mutex
	conns    []*websocket.Conn
}

func newWSRecorder(t *testing.T) *wsRecorder {
	t.Helper()
	r := &wsRecorder{received: make(chan telemetry, 64)}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	r.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		ws, err := upgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		r.mu.Lock()
		r.conns = append(r.conns, ws)
		r.mu.Unlock()
		defer ws.Close()
		for {
			var msg telemetry
			if err := ws.ReadJSON(&msg); err != nil {
				return
			}
			r.received <- msg
		}
	}))
	t.Cleanup(r.server.Close)
	return r
}

// dropAll simulates a Hub disconnect by closing every live connection.
func (r *wsRecorder) dropAll() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, ws := range r.conns {
		ws.Close()
	}
	r.conns = nil
}

func dial(t *testing.T, server *httptest.Server) *websocket.Conn {
	t.Helper()
	url := "ws" + server.URL[4:] + "/"
	ws, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	return ws
}

func expectSample(t *testing.T, r *wsRecorder, cpu float64, label string) {
	t.Helper()
	select {
	case got := <-r.received:
		if got.CPUPercent != cpu {
			t.Fatalf("%s: expected cpu=%v, got %v", label, cpu, got.CPUPercent)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("%s: timed out waiting for cpu=%v", label, cpu)
	}
}

func TestFlushQueueDrainsInOrderAcrossReconnect(t *testing.T) {
	recorder := newWSRecorder(t)
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	queue, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	// Hub unreachable: samples accumulate durably instead of being sent.
	base := time.Now().UTC().Truncate(time.Second)
	for i := range 3 {
		if err := queue.push(sampleAt(base.Add(time.Duration(i)*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}

	// Reconnect: the queued samples flush in FIFO order.
	conn := &safeConn{ws: dial(t, recorder.server)}
	if !flushQueue(conn, queue) {
		t.Fatal("flush did not write the queue")
	}
	if queue.len() == 0 {
		t.Fatal("samples were popped before an inbound frame confirmed the socket")
	}
	if err := queue.confirmInflight(0); err != nil {
		t.Fatal(err)
	}
	if queue.len() != 0 {
		t.Fatalf("queue not empty after the socket stayed live: %d", queue.len())
	}
	for i := range 3 {
		expectSample(t, recorder, float64(i+1), "initial flush")
	}

	// New samples after reconnect are pushed and flushed immediately.
	if err := queue.push(sampleAt(base.Add(3*time.Second), 4)); err != nil {
		t.Fatal(err)
	}
	if !flushQueue(conn, queue) {
		t.Fatal("queue should accept a write on a live connection")
	}
	if err := queue.confirmInflight(0); err != nil {
		t.Fatal(err)
	}
	expectSample(t, recorder, 4, "post-reconnect sample")

	// Disconnect: later samples stay queued, then flush in order on the next reconnect.
	recorder.dropAll()
	for i := 4; i < 6; i++ {
		if err := queue.push(sampleAt(base.Add(time.Duration(i)*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}
	conn2 := &safeConn{ws: dial(t, recorder.server)}
	if !flushQueue(conn2, queue) {
		t.Fatal("second reconnect should write the remaining queue")
	}
	if queue.len() == 0 {
		t.Fatal("reconnect flush popped samples before an inbound frame")
	}
	if err := queue.confirmInflight(0); err != nil {
		t.Fatal(err)
	}
	for i := 4; i < 6; i++ {
		expectSample(t, recorder, float64(i+1), "reconnect flush")
	}

	// Persistence across restart with a partially drained queue.
	if err := queue.push(sampleAt(base.Add(10*time.Second), 11)); err != nil {
		t.Fatal(err)
	}
	if err := queue.push(sampleAt(base.Add(11*time.Second), 12)); err != nil {
		t.Fatal(err)
	}
	reopened, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 2 {
		t.Fatalf("expected 2 entries after restart, got %d", reopened.len())
	}
	first, _ := reopened.peek()
	if first.CPUPercent != 11 {
		t.Fatalf("restart lost order: first cpu=%v", first.CPUPercent)
	}
}

func TestFlushQueueResetKeepsSamples(t *testing.T) {
	recorder := newWSRecorder(t)
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	queue, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	gen := queue.beginConnection()
	base := time.Now().UTC().Truncate(time.Second)
	for i := range 2 {
		if err := queue.push(sampleAt(base.Add(time.Duration(i)*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}
	conn := &safeConn{ws: dial(t, recorder.server)}
	if !flushQueue(conn, queue) {
		t.Fatal("flush write failed")
	}
	if queue.len() != 2 {
		t.Fatalf("write popped samples before confirmation: %d", queue.len())
	}
	// The socket dies before any inbound frame. The batch must stay on disk.
	recorder.dropAll()
	queue.endConnection(gen)
	if queue.len() != 2 {
		t.Fatalf("dead socket dropped samples: %d", queue.len())
	}
	reopened, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 2 {
		t.Fatalf("queue file lost samples after reset: %d", reopened.len())
	}
	// A later connection can send them again.
	next := reopened.beginConnection()
	conn2 := &safeConn{ws: dial(t, recorder.server)}
	if !flushQueue(conn2, reopened) {
		t.Fatal("reconnect flush failed")
	}
	if err := reopened.confirmInflight(next); err != nil {
		t.Fatal(err)
	}
	if reopened.len() != 0 {
		t.Fatalf("confirmed reconnect left %d samples", reopened.len())
	}
}

func TestMemoryQueueUsesTheSameFlushAPI(t *testing.T) {
	recorder := newWSRecorder(t)
	queue := openMemoryQueue(10, time.Hour)
	gen := queue.beginConnection()
	if err := queue.push(sampleAt(time.Now().UTC(), 7)); err != nil {
		t.Fatal(err)
	}
	conn := &safeConn{ws: dial(t, recorder.server)}
	if !flushQueue(conn, queue) {
		t.Fatal("memory flush failed")
	}
	if queue.len() != 1 {
		t.Fatalf("memory queue popped before confirmation: %d", queue.len())
	}
	if err := queue.confirmInflight(gen); err != nil {
		t.Fatal(err)
	}
	if queue.len() != 0 {
		t.Fatalf("memory queue not confirmed: %d", queue.len())
	}
	expectSample(t, recorder, 7, "memory queue")
}

func TestCapabilityNegotiationIntersection(t *testing.T) {
	caps := newCapabilitySet()
	if !caps.has("telemetry") || !caps.has("systemd_status") || !caps.has("diagnostics") {
		t.Fatal("defaults should enable all advertised capabilities")
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry"}})
	if !caps.has("telemetry") {
		t.Fatal("telemetry should remain negotiated")
	}
	if caps.has("systemd_status") || caps.has("diagnostics") {
		t.Fatal("non-negotiated capabilities must be disabled")
	}
	// Unknown names in an ack must not enable anything.
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"shell", "telemetry"}})
	if caps.has("shell") {
		t.Fatal("unknown capability must never be enabled")
	}
	if !caps.has("telemetry") {
		t.Fatal("telemetry should stay enabled")
	}
}

func TestFlushQueueRestampsDelayedSamplesAndPrunesExpired(t *testing.T) {
	recorder := newWSRecorder(t)
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	queue, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	// Older than MaxQueueAge (1h): must be pruned, not re-stamped.
	if err := queue.push(sampleAt(now.Add(-2*time.Hour), 1)); err != nil {
		t.Fatal(err)
	}
	// Delayed >120s (Hub MAX_TELEMETRY_AGE_MS) but within MaxQueueAge: must be re-stamped on flush.
	if err := queue.push(sampleAt(now.Add(-10*time.Minute), 42)); err != nil {
		t.Fatal(err)
	}

	conn := &safeConn{ws: dial(t, recorder.server)}
	beforeFlush := time.Now().UTC().Add(-2 * time.Second)
	if !flushQueue(conn, queue) {
		t.Fatal("flush did not write the surviving sample")
	}
	if err := queue.confirmInflight(0); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-recorder.received:
		if got.CPUPercent != 42 {
			t.Fatalf("expected surviving delayed sample cpu=42, got %v", got.CPUPercent)
		}
		ts, err := time.Parse(time.RFC3339, got.Timestamp)
		if err != nil {
			t.Fatalf("invalid flushed timestamp %q: %v", got.Timestamp, err)
		}
		if ts.Before(beforeFlush) || ts.After(time.Now().UTC().Add(2*time.Second)) {
			t.Fatalf("flushed timestamp was not re-stamped at send time: %s", got.Timestamp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for re-stamped sample")
	}
}

func writeProcFixtures(t *testing.T, root string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, "net"), 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"meminfo":                   "MemTotal: 1000 kB\nMemAvailable: 400 kB\n",
		"uptime":                    "100.5 200\n",
		"stat":                      "cpu  10 0 0 10 0 0 0 0 0 0\n",
		filepath.Join("net", "dev"): "Inter-| Receive\n face |bytes\n lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0\n eth0: 10 0 0 0 0 0 0 0 20 0 0 0 0 0 0 0\n",
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTelemetrySamplerQueuesSamplesWhileOffline(t *testing.T) {
	dir := t.TempDir()
	proc := filepath.Join(dir, "proc")
	writeProcFixtures(t, proc)
	path := filepath.Join(dir, "queue.jsonl")
	queue, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config{
		ProcRoot: proc,
		DiskPath: dir,
		Interval: 20 * time.Millisecond,
	}
	notify := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := startTelemetrySampler(ctx, cfg, newCPUSampler(proc), queue, notify)
	defer stop()

	deadline := time.Now().Add(2 * time.Second)
	for queue.len() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	stop()
	if queue.len() < 2 {
		t.Fatalf("expected offline sampler to queue >=2 samples, got %d", queue.len())
	}
	reopened, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.len() < 2 {
		t.Fatalf("expected >=2 durable samples on disk, got %d", reopened.len())
	}
}

func TestTelemetrySamplerStopWaitsForExitAndHaltsWrites(t *testing.T) {
	dir := t.TempDir()
	proc := filepath.Join(dir, "proc")
	writeProcFixtures(t, proc)
	path := filepath.Join(dir, "queue.jsonl")
	queue, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config{
		ProcRoot: proc,
		DiskPath: dir,
		Interval: 5 * time.Millisecond,
	}
	stop := startTelemetrySampler(context.Background(), cfg, newCPUSampler(proc), queue, make(chan struct{}, 1))
	defer stop()

	deadline := time.Now().Add(2 * time.Second)
	for queue.len() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	stop()
	// Calling stop again must be safe and non-blocking.
	stop()

	afterStop := queue.len()
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	time.Sleep(30 * time.Millisecond)
	if got := queue.len(); got != afterStop {
		t.Fatalf("sampler kept queueing after stop: before=%d after=%d", afterStop, got)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("sampler wrote queue file after stop: err=%v", err)
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("sampler left temporary queue file after stop: err=%v", err)
	}
}

func TestTelemetrySamplerQueuesRealSampleBeforeInterval(t *testing.T) {
	dir := t.TempDir()
	proc := filepath.Join(dir, "proc")
	writeProcFixtures(t, proc)
	queue := openMemoryQueue(100, time.Hour)
	cfg := config{ProcRoot: proc, DiskPath: dir, Interval: time.Hour}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := startTelemetrySampler(ctx, cfg, newCPUSampler(proc), queue, make(chan struct{}, 1))
	defer stop()
	if got := queue.len(); got != 1 {
		t.Fatalf("startup must queue the post-prime sample before the interval, got %d", got)
	}
}

func TestTelemetrySamplerSkipsUnreadableProc(t *testing.T) {
	empty := t.TempDir()
	queue := openMemoryQueue(100, time.Hour)
	cfg := config{ProcRoot: empty, DiskPath: empty, Interval: time.Hour}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := startTelemetrySampler(ctx, cfg, newCPUSampler(empty), queue, make(chan struct{}, 1))
	defer stop()
	if got := queue.len(); got != 0 {
		t.Fatalf("unreadable probes must not queue a sample, got %d", got)
	}
}

func TestFlushQueuePacesAndCapsUnderHubQuota(t *testing.T) {
	recorder := newWSRecorder(t)
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	queue, err := openQueue(path, 200, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	queue.pacer.now = func() time.Time { return now }

	const total = 45
	for i := range total {
		if err := queue.push(sampleAt(now.Add(-time.Duration(total-i)*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}

	gen := queue.beginConnection()
	conn := &safeConn{ws: dial(t, recorder.server)}

	// First flush caps at telemetryMaxFlushBatch (10) rather than dumping all 45 in a tight loop.
	if !flushQueue(conn, queue) {
		t.Fatal("first flush failed")
	}
	firstBatch := 0
	for range telemetryMaxFlushBatch {
		expectSample(t, recorder, float64(firstBatch+1), "first paced batch")
		firstBatch++
	}
	select {
	case extra := <-recorder.received:
		t.Fatalf("first flush exceeded batch cap: got unexpected cpu=%v", extra.CPUPercent)
	case <-time.After(50 * time.Millisecond):
	}
	if err := queue.confirmInflight(gen); err != nil {
		t.Fatal(err)
	}
	if queue.len() != total-telemetryMaxFlushBatch {
		t.Fatalf("expected %d remaining after first batch, got %d", total-telemetryMaxFlushBatch, queue.len())
	}

	// Further flushes within the same 60s window stop at telemetryMaxFramesWin (30),
	// safely below Hub TELEMETRY_MAX_FRAMES_PER_WINDOW (40), leaving the rest queued.
	for range 5 {
		if !flushQueue(conn, queue) {
			t.Fatal("subsequent flush failed")
		}
		if err := queue.confirmInflight(gen); err != nil {
			t.Fatal(err)
		}
	}
	for i := telemetryMaxFlushBatch; i < telemetryMaxFramesWin; i++ {
		expectSample(t, recorder, float64(i+1), "window-capped flush")
	}
	select {
	case extra := <-recorder.received:
		t.Fatalf("window cap exceeded: got unexpected cpu=%v", extra.CPUPercent)
	case <-time.After(50 * time.Millisecond):
	}
	if got := queue.len(); got != total-telemetryMaxFramesWin {
		t.Fatalf("expected %d samples retained in queue under window cap, got %d", total-telemetryMaxFramesWin, got)
	}

	// Once the 60s window slides past, the remaining 15 samples drain in FIFO order.
	now = now.Add(61 * time.Second)
	for queue.len() > 0 {
		if !flushQueue(conn, queue) {
			t.Fatal("post-window flush failed")
		}
		if err := queue.confirmInflight(gen); err != nil {
			t.Fatal(err)
		}
	}
	for i := telemetryMaxFramesWin; i < total; i++ {
		expectSample(t, recorder, float64(i+1), "post-window flush")
	}
}

func TestFlushQueueRespectsConfigHashWorkQuota(t *testing.T) {
	recorder := newWSRecorder(t)
	queue := openMemoryQueue(100, time.Hour)
	now := time.Now().UTC().Truncate(time.Second)
	queue.pacer.now = func() time.Time { return now }

	// 20 hashes per sample -> telemetryMaxHashesWin (160) admits 8 frames per 60s window.
	hashes := map[string]string{}
	for i := range 20 {
		hashes[filepath.Join("/etc/conf", string(rune('a'+i))+".conf")] = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	}
	for i := range 12 {
		s := sampleAt(now.Add(-time.Duration(12-i)*time.Second), float64(i+1))
		s.ConfigHashes = hashes
		if err := queue.push(s); err != nil {
			t.Fatal(err)
		}
	}

	gen := queue.beginConnection()
	conn := &safeConn{ws: dial(t, recorder.server)}
	if !flushQueue(conn, queue) {
		t.Fatal("hash-paced flush failed")
	}
	if err := queue.confirmInflight(gen); err != nil {
		t.Fatal(err)
	}
	for i := range 8 {
		expectSample(t, recorder, float64(i+1), "hash quota batch")
	}
	select {
	case extra := <-recorder.received:
		t.Fatalf("config hash work quota exceeded: got unexpected cpu=%v", extra.CPUPercent)
	case <-time.After(50 * time.Millisecond):
	}
	if queue.len() != 4 {
		t.Fatalf("expected 4 samples retained under hash work quota, got %d", queue.len())
	}
}
