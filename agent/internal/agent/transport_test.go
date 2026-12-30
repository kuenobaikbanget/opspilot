package agent

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// envelopeRecorder records raw inbound frames so tests can inspect the stamped
// envelope-level replay fields (seq/msgId) exactly as the Hub sees them.
type envelopeRecorder struct {
	server   *httptest.Server
	mu       sync.Mutex
	frames   []map[string]interface{}
	received chan map[string]interface{}
}

func newEnvelopeRecorder(t *testing.T) *envelopeRecorder {
	t.Helper()
	r := &envelopeRecorder{received: make(chan map[string]interface{}, 64)}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	r.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		ws, err := upgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		for {
			var msg map[string]interface{}
			if err := ws.ReadJSON(&msg); err != nil {
				return
			}
			r.mu.Lock()
			r.frames = append(r.frames, msg)
			r.mu.Unlock()
			r.received <- msg
		}
	}))
	t.Cleanup(r.server.Close)
	return r
}

func TestSendStampsMonotonicSeqAndUniqueMsgID(t *testing.T) {
	recorder := newEnvelopeRecorder(t)
	conn := &safeConn{ws: dial(t, recorder.server)}

	for i := range 5 {
		if err := conn.send(telemetry{Type: "telemetry", Timestamp: time.Now().UTC().Format(time.RFC3339), CPUPercent: float64(i)}); err != nil {
			t.Fatal(err)
		}
	}
	seen := map[string]bool{}
	for range 5 {
		select {
		case frame := <-recorder.received:
			seq, ok := frame["seq"].(float64)
			if !ok || seq != float64(int(seq)) || seq < 1 {
				t.Fatalf("seq missing or not a positive integer: %v", frame["seq"])
			}
			msgID, ok := frame["msgId"].(string)
			if !ok || len(msgID) != 32 || seen[msgID] {
				t.Fatalf("msgId missing, not unique or malformed: %v", frame["msgId"])
			}
			seen[msgID] = true
			// The typed payload keys survive untouched for the Hub's strict parser.
			if frame["type"] != "telemetry" || frame["cpuPercent"] == nil {
				t.Fatalf("payload corrupted by envelope stamping: %v", frame)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for stamped frames")
		}
	}

	// Sequence numbers are strictly increasing across frames on one connection.
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	for i := 1; i < len(recorder.frames); i++ {
		prev := recorder.frames[i-1]["seq"].(float64)
		cur := recorder.frames[i]["seq"].(float64)
		if cur <= prev {
			t.Fatalf("seq not monotonic: %v then %v", prev, cur)
		}
	}
}

func TestSendSeqResetsPerConnection(t *testing.T) {
	recorder := newEnvelopeRecorder(t)
	conn := &safeConn{ws: dial(t, recorder.server)}
	_ = conn.send(helloMessage{Type: "hello", ProtocolVersion: protocolVersion, AgentVersion: agentVersion})
	first := <-recorder.received
	if first["seq"] != float64(1) {
		t.Fatalf("first frame on a fresh connection should start at seq=1, got %v", first["seq"])
	}

	// A new connection (reconnect) starts its own monotonic sequence at 1: the Hub
	// treats the new transport session as a fresh replay domain.
	conn2 := &safeConn{ws: dial(t, recorder.server)}
	_ = conn2.send(helloMessage{Type: "hello", ProtocolVersion: protocolVersion, AgentVersion: agentVersion})
	second := <-recorder.received
	if second["seq"] != float64(1) {
		t.Fatalf("reconnected session should restart at seq=1, got %v", second["seq"])
	}
	if second["msgId"] == first["msgId"] {
		t.Fatal("msgId must be unique per frame, not per sequence number")
	}
}

func TestReadLoopHandlesHubCloseCodes(t *testing.T) {
	// A hub that closes with each hardening close code in turn.
	for _, code := range []int{closeReplayDetected, closeSessionTTLExceeded, closeTelemetryFlood} {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			ws, err := upgrader.Upgrade(w, req, nil)
			if err != nil {
				return
			}
			_ = ws.WriteControl(websocket.CloseMessage,
				websocket.FormatCloseMessage(code, "test"), time.Now().Add(time.Second))
			ws.Close()
		}))
		url := "ws" + server.URL[4:] + "/"
		ws, _, err := websocket.DefaultDialer.Dial(url, nil)
		if err != nil {
			t.Fatal(err)
		}
		var envelope map[string]interface{}
		err = ws.ReadJSON(&envelope)
		server.Close()
		if err == nil {
			t.Fatalf("code %d: expected a read error", code)
		}
		var closeErr *websocket.CloseError
		if !errors.As(err, &closeErr) || closeErr.Code != code {
			t.Fatalf("code %d: got %v", code, err)
		}
		ws.Close()
	}
}

func TestTransportSessionTTLIsBounded(t *testing.T) {
	if transportSessionTTL < time.Minute || transportSessionTTL > 30*24*time.Hour {
		t.Fatalf("transport TTL out of bounds: %s", transportSessionTTL)
	}
	t.Setenv("OPSPILOT_TRANSPORT_TTL_SECONDS", "not-a-number")
	if got := time.Duration(clampInt(env("OPSPILOT_TRANSPORT_TTL_SECONDS", "21600"), 60, 30*86400, 21600)) * time.Second; got != 21600*time.Second {
		t.Fatalf("invalid TTL env should fall back to 6h, got %s", got)
	}
}

// TestFrameRejectedKeepsQueueAndAppliesBackoff verifies Finding 1 end-to-end on runConnection:
// 1. Receiving frame_rejected does NOT call confirmQueue() (queued samples stay on disk).
// 2. Receiving frame_rejected disarms inflight so a subsequent ping/pong during backoff
//    does NOT pop the rejected samples either.
// 3. Telemetry sends pause for retryAfterSeconds even when notify fires, and resume
//    after the pause expires so the queued samples are delivered cleanly.
func TestFrameRejectedKeepsQueueAndAppliesBackoff(t *testing.T) {
	path := filepath.Join(t.TempDir(), "queue.jsonl")
	queue, err := openQueue(path, 100, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Truncate(time.Second)
	for i := range 2 {
		if err := queue.push(sampleAt(base.Add(time.Duration(i)*time.Second), float64(i+1))); err != nil {
			t.Fatal(err)
		}
	}

	var rejectedSent atomic.Bool
	var telemetryDuringBackoff atomic.Int64
	var rejectAt time.Time
	var mu sync.Mutex
	var trace []string
	confirmedCh := make(chan struct{}, 1)

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		ws, err := upgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		var initialSeen int
		var seenTelemetryAfterReject int
		for {
			var msg map[string]interface{}
			if err := ws.ReadJSON(&msg); err != nil {
				mu.Lock()
				trace = append(trace, err.Error())
				mu.Unlock()
				return
			}
			mu.Lock()
			trace = append(trace, msg["type"].(string))
			mu.Unlock()
			switch msg["type"] {
			case "hello":
				_ = ws.WriteJSON(map[string]interface{}{
					"type":            "hello_ack",
					"protocolVersion": 3,
					"capabilities":    []string{"telemetry"},
				})
			case "telemetry":
				if !rejectedSent.Load() {
					initialSeen++
					// Wait for both frames of the initial 2-sample batch before rejecting so
					// no initial-batch frame remains in the TCP buffer after frame_rejected.
					if initialSeen == 2 && rejectedSent.CompareAndSwap(false, true) {
						mu.Lock()
						rejectAt = time.Now()
						mu.Unlock()
						_ = ws.WriteJSON(map[string]interface{}{
							"type":              "frame_rejected",
							"reason":            "rate_limited",
							"rejected":          1,
							"retryAfterSeconds": 1,
						})
						_ = ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second))
					}
					continue
				}
				mu.Lock()
				elapsed := time.Since(rejectAt)
				mu.Unlock()
				if elapsed < 800*time.Millisecond {
					telemetryDuringBackoff.Add(1)
				}
				seenTelemetryAfterReject++
				if seenTelemetryAfterReject == 2 {
					// Confirm delivery via a Hub ping after both post-backoff samples arrive.
					_ = ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second))
					select {
					case confirmedCh <- struct{}{}:
					default:
					}
				}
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
	cfg := config{ProcRoot: dir, DiskPath: dir, Interval: 200 * time.Millisecond}
	notify := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		runConnection(ctx, ws, cfg, queue, nil, notify)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})

	// Wait until the server has sent frame_rejected + ping.
	deadline := time.Now().Add(3 * time.Second)
	for !rejectedSent.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !rejectedSent.Load() {
		t.Fatal("server never saw initial telemetry to reject")
	}

	// Trigger notify during the 1s backoff window and verify samples remain on disk.
	time.Sleep(150 * time.Millisecond)
	select {
	case notify <- struct{}{}:
	default:
	}
	time.Sleep(200 * time.Millisecond)
	if got := queue.len(); got != 2 {
		t.Fatalf("frame_rejected or ping popped queued samples prematurely: len=%d want 2", got)
	}
	if got := telemetryDuringBackoff.Load(); got != 0 {
		t.Fatalf("agent sent %d telemetry frames during retryAfterSeconds backoff", got)
	}

	// After retryAfterSeconds expires, the queued samples resend and drain cleanly.
	select {
	case <-confirmedCh:
	case <-time.After(4 * time.Second):
		mu.Lock()
		tr := append([]string(nil), trace...)
		mu.Unlock()
		t.Fatalf("timed out waiting for post-backoff telemetry redelivery (queue.len=%d trace=%v)", queue.len(), tr)
	}
	deadline = time.Now().Add(2 * time.Second)
	for queue.len() > 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if queue.len() != 0 {
		t.Fatalf("expected queue to drain after confirmed post-backoff delivery, remaining=%d", queue.len())
	}
}
