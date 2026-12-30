package agent

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// TestFlushQueuePreservesSampledAt verifies that a queued sample re-stamped at flush time
// keeps its original collection timestamp in SampledAt, and that a sample already carrying
// SampledAt is not overwritten.
func TestFlushQueuePreservesSampledAt(t *testing.T) {
	recorder := newWSRecorder(t)
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	queue, err := openQueue(path, 100, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	orig := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Second).Format(time.RFC3339)
	delayed := sampleAt(time.Now().UTC().Add(-2*time.Hour), 42)
	delayed.Timestamp = orig
	if err := queue.push(delayed); err != nil {
		t.Fatal(err)
	}
	// A sample that already has SampledAt (e.g. re-queued after a partial flush) keeps it.
	stamped := sampleAt(time.Now().UTC().Add(-time.Hour), 43)
	stamped.SampledAt = time.Now().UTC().Add(-time.Hour).Truncate(time.Second).Format(time.RFC3339)
	if err := queue.push(stamped); err != nil {
		t.Fatal(err)
	}

	conn := &safeConn{ws: dial(t, recorder.server)}
	beforeFlush := time.Now().UTC().Add(-2 * time.Second)
	if !flushQueue(conn, queue) {
		t.Fatal("flush did not write the queue")
	}
	if err := queue.confirmInflight(0); err != nil {
		t.Fatal(err)
	}

	readFrame := func() telemetry {
		t.Helper()
		select {
		case got := <-recorder.received:
			return got
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for flushed sample")
			return telemetry{}
		}
	}
	first := readFrame()
	if first.CPUPercent != 42 {
		t.Fatalf("expected cpu=42, got %v", first.CPUPercent)
	}
	if first.SampledAt != orig {
		t.Fatalf("SampledAt not preserved on re-stamp: got %q want %q", first.SampledAt, orig)
	}
	ts, err := time.Parse(time.RFC3339, first.Timestamp)
	if err != nil {
		t.Fatalf("invalid flushed timestamp %q: %v", first.Timestamp, err)
	}
	if ts.Before(beforeFlush) || ts.After(time.Now().UTC().Add(2*time.Second)) {
		t.Fatalf("timestamp was not re-stamped at send time: %s", first.Timestamp)
	}
	second := readFrame()
	if second.SampledAt != stamped.SampledAt {
		t.Fatalf("existing SampledAt overwritten: got %q want %q", second.SampledAt, stamped.SampledAt)
	}
}

// TestReconnectBackoffBoundedJitterAndCredentialFloor covers the reconnect delay policy:
// 2s..60s exponential cap, +50% jitter bounds, and the >=60s floor on HTTP 401.
func TestReconnectBackoffBoundedJitterAndCredentialFloor(t *testing.T) {
	want := []time.Duration{2, 4, 8, 16, 32, 60, 60, 60}
	for attempt, w := range want {
		if got := nextReconnectDelay(attempt); got != w*time.Second {
			t.Fatalf("attempt %d: got %s want %s", attempt, got, w*time.Second)
		}
	}
	if got := nextReconnectDelay(-5); got != 2*time.Second {
		t.Fatalf("negative attempt should clamp to the minimum, got %s", got)
	}
	if got := nextReconnectDelay(1000); got != 60*time.Second {
		t.Fatalf("huge attempt should clamp to the max, got %s", got)
	}
	for attempt := 0; attempt < 10; attempt++ {
		base := nextReconnectDelay(attempt)
		if d := reconnectDelay(attempt, 0, func() float64 { return 0 }); d != base {
			t.Fatalf("attempt %d: zero jitter should equal base %s, got %s", attempt, base, d)
		}
		d := reconnectDelay(attempt, 0, func() float64 { return 0.999999 })
		if d < base || d > base+base/2 {
			t.Fatalf("attempt %d: jittered delay %s outside [%s, %s]", attempt, d, base, base+base/2)
		}
	}
	// Credential rejection (401) waits at least 60s even on the first attempt.
	if d := reconnectDelay(0, http.StatusUnauthorized, func() float64 { return 0 }); d < credentialRejectedDelay {
		t.Fatalf("401 delay %s below the %s floor", d, credentialRejectedDelay)
	}
	if d := reconnectDelay(0, http.StatusUnauthorized, nil); d != credentialRejectedDelay {
		t.Fatalf("401 delay without jitter should be exactly %s, got %s", credentialRejectedDelay, d)
	}
	// Other failures are unaffected by the credential floor.
	if d := reconnectDelay(0, http.StatusInternalServerError, func() float64 { return 0 }); d != 2*time.Second {
		t.Fatalf("non-401 delay should stay at the base, got %s", d)
	}
}

func TestSleepContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	start := time.Now()
	cancel()
	if sleepContext(ctx, time.Hour) {
		t.Fatal("cancelled context must not sleep")
	}
	if time.Since(start) > time.Second {
		t.Fatal("cancelled context returned too late")
	}
	if !sleepContext(context.Background(), time.Millisecond) {
		t.Fatal("live context should complete the sleep")
	}
}

// TestRunConnectionPingPongAndGracefulShutdown runs runConnection against a test Hub that
// counts the agent's pings, answers with its own pings (counted as pongs on the agent side
// via the default pong handling), and verifies: (a) the agent pings on its ticker, (b) the
// agent's read deadline is extended by inbound pings so the connection survives beyond
// pongWait, and (c) cancelling the context stops runConnection promptly and closes the socket.
func TestRunConnectionPingPongAndGracefulShutdown(t *testing.T) {
	oldPong, oldPing := pongWait, pingPeriod
	pongWait = 150 * time.Millisecond
	pingPeriod = 20 * time.Millisecond
	t.Cleanup(func() { pongWait, pingPeriod = oldPong, oldPing })

	var pingsReceived, pongsReceived atomic.Int64
	var readErr atomic.Value // error
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		ws, err := upgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		ws.SetPingHandler(func(data string) error {
			pingsReceived.Add(1)
			return ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		})
		ws.SetPongHandler(func(data string) error {
			pongsReceived.Add(1)
			return ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		})
		// Hub-side heartbeat: ping the agent frequently so its read deadline must be
		// extended by the ping handler to survive past pongWait.
		go func() {
			for {
				if err := ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()
		for {
			var msg map[string]any
			if err := ws.ReadJSON(&msg); err != nil {
				readErr.Store(err)
				return
			}
		}
	}))
	t.Cleanup(server.Close)

	wsURL := "ws" + server.URL[4:] + "/"
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	cfg := config{ProcRoot: dir, DiskPath: dir, Interval: time.Hour}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		runConnection(ctx, ws, cfg, nil, nil, nil)
	}()

	// Let the connection run well past pongWait (150ms): only possible if inbound pings
	// extend the agent's read deadline.
	time.Sleep(500 * time.Millisecond)
	if got := pingsReceived.Load(); got < 2 {
		t.Fatalf("agent sent too few pings in 500ms (pingPeriod=20ms): %d", got)
	}
	if readErr.Load() != nil {
		t.Fatalf("connection died before shutdown although the Hub kept pinging: %v", readErr.Load())
	}
	if got := pongsReceived.Load(); got < 1 {
		t.Fatalf("agent did not answer Hub pings with pongs: %d", got)
	}

	// Graceful shutdown: cancel must stop runConnection promptly and close the socket.
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("runConnection did not return promptly after context cancellation")
	}
	deadline := time.Now().Add(2 * time.Second)
	for readErr.Load() == nil && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if readErr.Load() == nil {
		t.Fatal("server read loop never observed the closed socket")
	}
}
