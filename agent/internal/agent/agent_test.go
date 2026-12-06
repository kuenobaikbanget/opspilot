package agent

import (
	"path/filepath"
	"testing"
)

func TestRedaction(t *testing.T) {
	out := redact("password=supersecret token=abc")
	if out == "password=supersecret token=abc" {
		t.Fatal("redaction did not run")
	}
}
func TestMemParsing(t *testing.T) {
	m := parseMem([]byte("MemTotal: 1000 kB\nMemAvailable: 200 kB\n"))
	if m["MemTotal"] != 1000 || m["MemAvailable"] != 200 {
		t.Fatalf("bad parse: %v", m)
	}
}
func TestWSAddress(t *testing.T) {
	s, err := wsAddress("https://hub.example")
	if err != nil || s != "wss://hub.example/api/agents/connect" {
		t.Fatalf("got %s %v", s, err)
	}
}

func TestQueuePathDefaultsBesideStatePath(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "identity.json")
	t.Setenv("OPSPILOT_AGENT_STATE_PATH", state)
	t.Setenv("OPSPILOT_QUEUE_PATH", "")
	if got, want := readConfig().QueuePath, filepath.Join(dir, "queue.jsonl"); got != want {
		t.Fatalf("QueuePath = %q, want %q", got, want)
	}

	customQueue := filepath.Join(dir, "custom", "my-queue.jsonl")
	t.Setenv("OPSPILOT_QUEUE_PATH", customQueue)
	if got := readConfig().QueuePath; got != customQueue {
		t.Fatalf("QueuePath override = %q, want %q", got, customQueue)
	}
}
