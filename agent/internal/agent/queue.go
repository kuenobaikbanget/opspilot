package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// diskQueue is a bounded FIFO of telemetry samples. A disk queue persists JSON lines.
// A memory queue (path empty, memory set) keeps the same push/flush API when the file
// cannot be opened. Samples are removed only after a later inbound frame on the same
// connection shows the write stayed on the live socket. WriteJSON success is only the
// kernel buffer: a reset leaves the batch queued for the next connection. Capacity and
// age caps bound the queue; once full, the oldest entries are dropped first.
type diskQueue struct {
	path       string
	memory     bool
	maxEntries int
	maxAge     time.Duration

	flushMu sync.Mutex
	mu      sync.Mutex
	headSeq uint64
	entries []telemetry

	// connGen identifies the live connection. An in-flight batch is armed only for
	// that generation and is popped only when that same connection observes a later
	// inbound frame. A newer generation never confirms or skips the previous batch.
	connGen       uint64
	inflight      bool
	inflightGen   uint64
	inflightUntil uint64
}

// openMemoryQueue is the in-memory fallback used when the queue file cannot be opened.
// push and flush behave like the disk queue, without a durable file.
func openMemoryQueue(maxEntries int, maxAge time.Duration) *diskQueue {
	if maxEntries < 1 {
		maxEntries = 1
	}
	return &diskQueue{memory: true, maxEntries: maxEntries, maxAge: maxAge}
}

// openQueue loads (or creates) the queue file, skipping corrupt lines instead of failing.
func openQueue(path string, maxEntries int, maxAge time.Duration) (*diskQueue, error) {
	if maxEntries < 1 {
		maxEntries = 1
	}
	q := &diskQueue{path: path, maxEntries: maxEntries, maxAge: maxAge}
	if dir := filepath.Dir(path); dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return q, nil
	}
	if err != nil {
		return nil, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var t telemetry
		if err := json.Unmarshal([]byte(line), &t); err != nil || t.Type != "telemetry" {
			log.Printf("telemetry queue: skipping corrupt line")
			continue
		}
		q.entries = append(q.entries, t)
	}
	q.enforceLocked(time.Now())
	return q, nil
}

// enforceLocked drops entries beyond the age cap and then beyond the capacity cap (oldest first).
func (q *diskQueue) enforceLocked(now time.Time) {
	if q.maxAge > 0 {
		cutoff := now.Add(-q.maxAge)
		first := 0
		for first < len(q.entries) {
			ts, err := time.Parse(time.RFC3339, q.entries[first].Timestamp)
			if err != nil || ts.After(cutoff) {
				break
			}
			first++
		}
		if first > 0 {
			q.entries = append([]telemetry(nil), q.entries[first:]...)
			q.headSeq += uint64(first)
		}
	}
	if len(q.entries) > q.maxEntries {
		dropped := len(q.entries) - q.maxEntries
		q.entries = append([]telemetry(nil), q.entries[dropped:]...)
		q.headSeq += uint64(dropped)
	}
}

// persistLocked atomically rewrites the queue file (temp file + fsync + rename + dir fsync).
// An in-memory queue has nothing to rewrite.
func (q *diskQueue) persistLocked() error {
	if q.memory {
		return nil
	}
	var buf bytes.Buffer
	for _, entry := range q.entries {
		line, err := json.Marshal(entry)
		if err != nil {
			return err
		}
		buf.Write(line)
		buf.WriteByte('\n')
	}
	tmp := q.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(buf.Bytes()); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, q.path); err != nil {
		return err
	}
	if dir, err := os.Open(filepath.Dir(q.path)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

// push durably appends one sample, enforcing the age and capacity caps.
func (q *diskQueue) push(t telemetry) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.entries = append(q.entries, t)
	q.enforceLocked(time.Now())
	return q.persistLocked()
}

// peek returns the oldest queued sample without removing it.
func (q *diskQueue) peek() (telemetry, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.entries) == 0 {
		return telemetry{}, false
	}
	return q.entries[0], true
}

// popN removes the n oldest entries (only after they were sent) and persists the queue.
func (q *diskQueue) popN(n int) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if n > len(q.entries) {
		n = len(q.entries)
	}
	if n <= 0 {
		return nil
	}
	q.entries = append([]telemetry(nil), q.entries[n:]...)
	q.headSeq += uint64(n)
	return q.persistLocked()
}

func (q *diskQueue) len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.entries)
}

// snapshot returns a copy of the queued entries in FIFO order.
func (q *diskQueue) snapshot() []telemetry {
	q.mu.Lock()
	defer q.mu.Unlock()
	return append([]telemetry(nil), q.entries...)
}

// pruneAndSnapshot drops expired entries before returning a consistent FIFO snapshot and its starting sequence.
func (q *diskQueue) pruneAndSnapshot(now time.Time) ([]telemetry, uint64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	before := len(q.entries)
	q.enforceLocked(now)
	if len(q.entries) != before {
		if err := q.persistLocked(); err != nil {
			log.Printf("telemetry queue persist failed: %v", err)
		}
	}
	return append([]telemetry(nil), q.entries...), q.headSeq
}

// popUpTo removes entries with sequence numbers strictly below endSeq, so concurrent capacity evictions never drop unsent samples.
func (q *diskQueue) popUpTo(endSeq uint64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if endSeq <= q.headSeq {
		return nil
	}
	drop := int(endSeq - q.headSeq)
	if drop > len(q.entries) {
		drop = len(q.entries)
	}
	q.entries = append([]telemetry(nil), q.entries[drop:]...)
	q.headSeq += uint64(drop)
	return q.persistLocked()
}

// beginConnection starts a new socket generation. A previous in-flight batch is forgotten
// without being popped, so those samples stay queued for this connection.
func (q *diskQueue) beginConnection() uint64 {
	if q == nil {
		return 0
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	q.connGen++
	q.inflight = false
	return q.connGen
}

// endConnection forgets an in-flight batch for this generation without removing samples.
func (q *diskQueue) endConnection(gen uint64) {
	if q == nil {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.connGen == gen {
		q.inflight = false
	}
}

func (q *diskQueue) armInflight(gen, end uint64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.connGen != gen {
		return
	}
	if !q.inflight || end > q.inflightUntil {
		q.inflightUntil = end
	}
	q.inflight = true
	q.inflightGen = gen
}

// inflightSkip is how many snapshot entries at startSeq were already written on this
// connection and are waiting for an inbound frame. They must not be sent again.
func (q *diskQueue) inflightSkip(gen, startSeq uint64, n int) int {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.inflight || q.inflightGen != gen || q.inflightUntil <= startSeq {
		return 0
	}
	skip := int(q.inflightUntil - startSeq)
	if skip > n {
		return n
	}
	return skip
}

// confirmInflight pops the in-flight batch after a later inbound frame on this connection.
// A frame from a newer or older generation does not pop anything.
func (q *diskQueue) confirmInflight(gen uint64) error {
	if q == nil {
		return nil
	}
	q.mu.Lock()
	if !q.inflight || q.inflightGen != gen || q.connGen != gen {
		q.mu.Unlock()
		return nil
	}
	end := q.inflightUntil
	q.inflight = false
	q.mu.Unlock()
	return q.popUpTo(end)
}

// flushQueue sends queued samples in FIFO order, re-stamping each frame at send time so
// delayed samples stay within the Hub's timestamp window. Written samples stay in the
// queue until confirmInflight. A send error does not arm a pop: a reset after WriteJSON
// must not drop samples. It returns false when the socket write failed.
func flushQueue(conn *safeConn, q *diskQueue) bool {
	if q == nil {
		return true
	}
	q.flushMu.Lock()
	defer q.flushMu.Unlock()
	q.mu.Lock()
	gen := q.connGen
	q.mu.Unlock()
	entries, startSeq := q.pruneAndSnapshot(time.Now())
	skip := q.inflightSkip(gen, startSeq, len(entries))
	sent := 0
	for _, t := range entries[skip:] {
		// Re-stamp at send time: the Hub bounds timestamp age, and queued samples keep order.
		// The original collection time is preserved in sampledAt so the Hub can chart the
		// sample at its true collection time (bounded to 24h) instead of the flush time.
		if t.SampledAt == "" {
			t.SampledAt = t.Timestamp
		}
		t.Timestamp = time.Now().UTC().Format(time.RFC3339)
		if err := conn.send(t); err != nil {
			log.Printf("queued telemetry send failed: %v", err)
			return false
		}
		sent++
	}
	if sent > 0 {
		q.armInflight(gen, startSeq+uint64(skip+sent))
	}
	return true
}
