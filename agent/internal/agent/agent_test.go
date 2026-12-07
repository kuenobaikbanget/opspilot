package agent

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestRedaction(t *testing.T) {
	out := redact("password=supersecret token=abc")
	if out == "password=supersecret token=abc" {
		t.Fatal("redaction did not run")
	}
	cookie := redact("Cookie: session=abc; secret=xyz")
	if cookie != "Cookie: [REDACTED_COOKIE]" {
		t.Fatalf("cookie header not redacted: %q", cookie)
	}
	stripe := redact("key sk_live_51HabcDEF1234567890")
	if stripe != "key [REDACTED_STRIPE_KEY]" || strings.Contains(stripe, "sk_live_") {
		t.Fatalf("stripe key not redacted: %q", stripe)
	}
	oauth := redact("Authorization: OAuth super-secret-token")
	if oauth != "Authorization: OAuth [REDACTED]" || strings.Contains(oauth, "super-secret-token") {
		t.Fatalf("oauth authorization not redacted: %q", oauth)
	}
}

func TestSampleSkipsFailedProbeAndUnprimedCPU(t *testing.T) {
	empty := t.TempDir()
	if _, ok := sample(config{ProcRoot: empty, DiskPath: empty}, newCPUSampler(empty)); ok {
		t.Fatal("a missing proc probe must not queue a zero sample")
	}
	proc := t.TempDir()
	writeProcFixtures(t, proc)
	cpu := newCPUSampler(proc)
	if _, ok := sample(config{ProcRoot: proc, DiskPath: proc}, cpu); ok {
		t.Fatal("the first CPU reading only primes the delta")
	}
	got, ok := sample(config{ProcRoot: proc, DiskPath: proc}, cpu)
	if !ok {
		t.Fatal("a repeated successful probe must be queued")
	}
	if got.CPUPercent != 0 || got.MemoryPercent <= 0 || got.UptimeSeconds == 0 {
		t.Fatalf("successful probes should be real measurements: %+v", got)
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
