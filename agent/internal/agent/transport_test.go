package agent

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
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
