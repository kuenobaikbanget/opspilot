package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Bounded durable queue for collected security events (Stage 2 durability).
//
// securityEventQueue buffers securityEventItem values on disk (JSON lines) so events
// detected while the Hub socket is down — or while hello_ack has not yet negotiated
// the ack-gated "security_events" capability — are flushed after reconnect instead of
// being dropped. It follows the reliability style of diskQueue in queue.go: a bounded
// FIFO with atomic temp-file+rename persistence (0600), corrupt-line tolerance on
// load, and an in-memory fallback when the file cannot be opened. Unlike telemetry,
// items are removed only after their batch send succeeds, and observedAt is never
// re-stamped: it is the true collection time, so entries older than
// securityQueueMaxEventAge (14 minutes, safely under the Hub's 15-minute
// MAX_SECURITY_EVENT_AGE_MS) are pruned before every send and never cause a Hub
// frame rejection. Nothing secret is ever queued: items are the same bounded,
// sanitized wire items the collectors emit (no API keys, log lines or file contents).

const (
	// securityQueueFileName is the default queue file name, derived alongside
	// OPSPILOT_AGENT_STATE_PATH unless OPSPILOT_SECURITY_QUEUE_PATH overrides it.
	securityQueueFileName = "security-events.queue.jsonl"
	// securityQueueDefaultMaxEntries caps queued items; the oldest are dropped first.
	securityQueueDefaultMaxEntries = 500
	// securityQueueMaxFileBytes caps how much of the queue file is read on load.
	securityQueueMaxFileBytes = 512 * 1024
	// securityQueueMaxEventAge is the oldest observedAt still worth sending: 14
	// minutes stays safely under the Hub's 15-minute MAX_SECURITY_EVENT_AGE_MS.
	securityQueueMaxEventAge = 14 * time.Minute
	// securityQueueMaxFutureSkew mirrors the Hub's MAX_CLOCK_SKEW_MS (5 s): items
	// dated further in the future would be rejected, so they are pruned before send.
	securityQueueMaxFutureSkew = 5 * time.Second
	// maxSecurityQueueLineBytes bounds one persisted line; a single event never
	// legitimately exceeds one whole-frame budget.
	maxSecurityQueueLineBytes = maxSecurityEventsBytes
)

// securityObservedAtLayout is the canonical wire timestamp format ("2006-01-02T15:04:05.000Z").
const securityObservedAtLayout = "2006-01-02T15:04:05.000Z"

// queuedSecurityEvent is one queue entry; seq is assigned monotonically at push so a
// flush can remove exactly the entries it sent even when concurrent pushes evict or
// expire entries in between (the same hazard diskQueue handles with headSeq).
type queuedSecurityEvent struct {
	seq  uint64
	item securityEventItem
}

type securityEventQueue struct {
	path       string
	memory     bool
	maxEntries int
	maxAge     time.Duration
	now        func() time.Time

	flushMu sync.Mutex
	mu      sync.Mutex
	nextSeq uint64
	entries []queuedSecurityEvent
}

// openMemorySecurityEventQueue is the bounded in-memory fallback used when the queue
// file cannot be opened or persistence is disabled ("none").
func openMemorySecurityEventQueue(maxEntries int, maxAge time.Duration) *securityEventQueue {
	if maxEntries < 1 {
		maxEntries = 1
	}
	if maxAge <= 0 {
		maxAge = securityQueueMaxEventAge
	}
	return &securityEventQueue{memory: true, maxEntries: maxEntries, maxAge: maxAge, now: time.Now}
}

// openSecurityEventQueue loads (or creates) the queue file, skipping corrupt,
// oversized or expired lines instead of failing. A "none" (or empty) path returns a
// bounded in-memory queue. Symlinks and non-regular files are refused with an error so
// the caller can fall back to memory; the file is never followed through a link.
func openSecurityEventQueue(path string, maxEntries int, maxAge time.Duration) (*securityEventQueue, error) {
	if maxEntries < 1 {
		maxEntries = 1
	}
	if maxAge <= 0 {
		maxAge = securityQueueMaxEventAge
	}
	p := strings.TrimSpace(path)
	if p == "" || strings.EqualFold(p, "none") {
		return openMemorySecurityEventQueue(maxEntries, maxAge), nil
	}
	q := &securityEventQueue{path: p, maxEntries: maxEntries, maxAge: maxAge, now: time.Now}
	if dir := filepath.Dir(p); dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}
	fi, err := os.Lstat(p)
	switch {
	case err == nil:
		if fi.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("security queue: refusing symlink %s", p)
		}
		if !fi.Mode().IsRegular() {
			return nil, fmt.Errorf("security queue: %s is not a regular file", p)
		}
	case !os.IsNotExist(err):
		return nil, err
	}
	f, err := os.Open(p)
	if err != nil {
		if os.IsNotExist(err) {
			return q, nil
		}
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, securityQueueMaxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > securityQueueMaxFileBytes {
		// Oversized file: keep only complete lines inside the byte cap.
		data = data[:securityQueueMaxFileBytes]
		if idx := bytes.LastIndexByte(data, '\n'); idx >= 0 {
			data = data[:idx+1]
		} else {
			data = nil
		}
		log.Printf("security queue: %s exceeds %d bytes; loading only the bounded prefix", p, securityQueueMaxFileBytes)
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if len(line) > maxSecurityQueueLineBytes {
			log.Printf("security queue: skipping oversized line (%d bytes)", len(line))
			continue
		}
		var item securityEventItem
		if err := json.Unmarshal([]byte(line), &item); err != nil {
			log.Printf("security queue: skipping corrupt line")
			continue
		}
		item, ok := normalizeLoadedSecurityEvent(item)
		if !ok || securityFrameSize([]securityEventItem{item}) > maxSecurityFrameBytes {
			log.Printf("security queue: skipping invalid or oversized event")
			continue
		}
		q.nextSeq++
		q.entries = append(q.entries, queuedSecurityEvent{seq: q.nextSeq, item: item})
	}
	q.enforceLocked(q.now(), false)
	return q, nil
}

// normalizeLoadedSecurityEvent re-validates a persisted item against the wire contract
// bounds (the file is agent-written, but a hand-edited or corrupted line must never
// produce a frame the Hub would reject). It returns false when the item is unusable.
func normalizeLoadedSecurityEvent(it securityEventItem) (securityEventItem, bool) {
	if !validAgentSecuritySource(it.Source) || !validSecurityCategory(it.Category) || !validSecuritySeverity(it.Severity) {
		return it, false
	}
	observed, err := time.Parse(securityObservedAtLayout, it.ObservedAt)
	if err != nil {
		return it, false
	}
	it.ObservedAt = observed.UTC().Format(securityObservedAtLayout)
	if it.EventCount < 1 {
		it.EventCount = 1
	}
	if it.EventCount > maxSecurityEventCount {
		it.EventCount = maxSecurityEventCount
	}
	if it.WindowSeconds < 0 {
		it.WindowSeconds = 0
	}
	if it.WindowSeconds > maxSecurityWindowSeconds {
		it.WindowSeconds = maxSecurityWindowSeconds
	}
	it.RuleName = boundSecurityString(it.RuleName, maxSecurityRuleNameChars)
	if it.RuleName == "" {
		it.RuleName = "security_event"
	}
	it.Summary = boundSecurityString(it.Summary, maxSecuritySummaryChars)
	if it.Summary == "" {
		it.Summary = "security event"
	}
	if it.SrcIP != nil {
		if canonical := canonicalSecurityIP(*it.SrcIP); canonical != "" {
			it.SrcIP = &canonical
		} else {
			it.SrcIP = nil
		}
	}
	if it.TargetService != nil {
		if t := boundSecurityString(*it.TargetService, maxSecurityTargetChars); t != "" {
			it.TargetService = &t
		} else {
			it.TargetService = nil
		}
	}
	it.Details = sanitizeSecurityDetails(it.Details)
	return it, true
}

// validAgentSecuritySource reports whether source is one of the agent-claimable
// sources in packages/contracts/src/security.ts (hub_auth is never agent-claimable).
func validAgentSecuritySource(source string) bool {
	switch source {
	case "agent_port_drift", "agent_fim", "ids_fail2ban", "ids_crowdsec":
		return true
	}
	return false
}

// validSecurityCategory mirrors SECURITY_EVENT_CATEGORIES in the contracts package.
func validSecurityCategory(category string) bool {
	switch category {
	case "auth_failure", "agent_auth_failure", "port_exposed", "config_tamper",
		"ssh_bruteforce", "web_scan", "web_exploit", "ban_action", "runtime_alert", "other":
		return true
	}
	return false
}

// validSecuritySeverity mirrors SECURITY_SEVERITIES in the contracts package.
func validSecuritySeverity(severity string) bool {
	switch severity {
	case "low", "medium", "high", "critical":
		return true
	}
	return false
}

// securityEventStale reports whether an item is unusable: an unparseable observedAt
// or one older than maxAge. The Hub rejects both, so they are dropped at push, load
// and send time.
func securityEventStale(item securityEventItem, now time.Time, maxAge time.Duration) bool {
	observed, err := time.Parse(securityObservedAtLayout, item.ObservedAt)
	if err != nil {
		return true
	}
	return maxAge > 0 && observed.Before(now.Add(-maxAge))
}

// securityEventBeyondSkew reports whether observedAt is dated further in the future
// than the Hub's MAX_CLOCK_SKEW_MS tolerance (5 s); such frames would be rejected, so
// they are pruned before send only (a fast local clock must not discard fresh
// collections at push time).
func securityEventBeyondSkew(item securityEventItem, now time.Time) bool {
	observed, err := time.Parse(securityObservedAtLayout, item.ObservedAt)
	if err != nil {
		return true
	}
	return observed.After(now.Add(securityQueueMaxFutureSkew))
}

// enforceLocked drops stale entries and then entries beyond the capacity cap (oldest
// first). forSend additionally drops beyond-skew future-dated entries; it is true only
// on the flush path.
func (q *securityEventQueue) enforceLocked(now time.Time, forSend bool) {
	kept := make([]queuedSecurityEvent, 0, len(q.entries))
	for _, e := range q.entries {
		if securityEventStale(e.item, now, q.maxAge) {
			continue
		}
		if forSend && securityEventBeyondSkew(e.item, now) {
			continue
		}
		kept = append(kept, e)
	}
	q.entries = kept
	if len(q.entries) > q.maxEntries {
		q.entries = append([]queuedSecurityEvent(nil), q.entries[len(q.entries)-q.maxEntries:]...)
	}
}

// persistLocked atomically rewrites the queue file (temp file + fsync + rename + dir
// fsync, 0600). Symlinks and non-regular targets are refused — the queue file is never
// written through a link. An in-memory queue has nothing to rewrite.
func (q *securityEventQueue) persistLocked() error {
	if q.memory {
		return nil
	}
	if fi, err := os.Lstat(q.path); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("security queue: refusing to write through symlink %s", q.path)
		}
		if !fi.Mode().IsRegular() {
			return fmt.Errorf("security queue: %s is not a regular file", q.path)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	var buf bytes.Buffer
	for _, entry := range q.entries {
		line, err := json.Marshal(entry.item)
		if err != nil {
			return err
		}
		buf.Write(line)
		buf.WriteByte('\n')
	}
	dir := filepath.Dir(q.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".security-events-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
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
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

// push durably appends items, enforcing the age and capacity caps. Items whose solo
// frame would exceed the contract byte cap are dropped here (log + skip) so a flush
// never has to drop mid-batch. Entries stay in memory even when the persist fails, so
// a broken disk degrades the queue to memory instead of losing events.
func (q *securityEventQueue) push(items ...securityEventItem) error {
	if len(items) == 0 {
		return nil
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, item := range items {
		if securityFrameSize([]securityEventItem{item}) > maxSecurityFrameBytes {
			log.Printf("security queue: dropping oversized event %q", item.RuleName)
			continue
		}
		q.nextSeq++
		q.entries = append(q.entries, queuedSecurityEvent{seq: q.nextSeq, item: item})
	}
	q.enforceLocked(q.now(), false)
	return q.persistLocked()
}

// pruneAndSnapshot drops expired entries (including future-skew ones the Hub would
// reject) and returns a consistent FIFO snapshot. The queue is persisted when
// pruning changed it.
func (q *securityEventQueue) pruneAndSnapshot(now time.Time) []queuedSecurityEvent {
	q.mu.Lock()
	defer q.mu.Unlock()
	before := len(q.entries)
	q.enforceLocked(now, true)
	if len(q.entries) != before {
		if err := q.persistLocked(); err != nil {
			log.Printf("security queue persist failed: %v", err)
		}
	}
	return append([]queuedSecurityEvent(nil), q.entries...)
}

// popThrough removes every entry with seq <= seq (the entries a flush sent) and
// persists. Entries pushed concurrently carry higher seqs and are never removed;
// entries already evicted by capacity or expiry are simply gone.
func (q *securityEventQueue) popThrough(seq uint64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if seq == 0 {
		return nil
	}
	kept := q.entries[:0]
	removed := 0
	for _, e := range q.entries {
		if e.seq <= seq {
			removed++
			continue
		}
		kept = append(kept, e)
	}
	if removed == 0 {
		return nil
	}
	q.entries = append([]queuedSecurityEvent(nil), kept...)
	return q.persistLocked()
}

func (q *securityEventQueue) len() int {
	if q == nil {
		return 0
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.entries)
}

// snapshot returns a copy of the queued items in FIFO order (test helper).
func (q *securityEventQueue) snapshot() []securityEventItem {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := make([]securityEventItem, 0, len(q.entries))
	for _, e := range q.entries {
		out = append(out, e.item)
	}
	return out
}

// flushSecurityEventQueue sends a bounded batch of queued security events in FIFO
// order through batchSecurityFrames. Expired items are pruned before sending so the
// Hub never rejects a stale observedAt. Entries are removed only after their batch
// send succeeds; a failed send leaves the unsent remainder queued for the next
// reconnect. It returns false when a socket write failed.
func flushSecurityEventQueue(conn *safeConn, q *securityEventQueue) bool {
	if q == nil {
		return true
	}
	q.flushMu.Lock()
	defer q.flushMu.Unlock()
	snap := q.pruneAndSnapshot(q.now())
	if len(snap) == 0 {
		return true
	}
	if len(snap) > maxSecurityItemsPerCycle {
		snap = snap[:maxSecurityItemsPerCycle]
	}
	items := make([]securityEventItem, 0, len(snap))
	for _, e := range snap {
		items = append(items, e.item)
	}
	// push and load both refuse solo-oversized items, so batchSecurityFrames never
	// drops one here and batch boundaries map 1:1 onto contiguous snapshot ranges.
	sentThrough := uint64(0)
	offset := 0
	for _, batch := range batchSecurityFrames(items) {
		if err := conn.send(securityEventsFrame{Type: "security_events", Events: batch}); err != nil {
			log.Printf("security events send failed: %v", err)
			if sentThrough > 0 {
				if err := q.popThrough(sentThrough); err != nil {
					log.Printf("security queue persist failed: %v", err)
				}
			}
			return false
		}
		offset += len(batch)
		sentThrough = snap[offset-1].seq
	}
	if sentThrough > 0 {
		if err := q.popThrough(sentThrough); err != nil {
			log.Printf("security queue persist failed: %v", err)
		}
	}
	return true
}

// startSecurityCollectorLoop runs the opt-in security collectors on cfg.SecurityInterval
// independently of the Hub socket, so events detected during disconnects (or before
// hello_ack negotiates security_events) are buffered into the queue instead of missed.
// Collection starts immediately in the background goroutine (a persisted baseline can
// then report offline changes without waiting one full interval). The returned stop
// function cancels the loop and waits for any in-flight collection to finish.
func startSecurityCollectorLoop(ctx context.Context, cfg config, collector *securityCollector, queue *securityEventQueue, notify chan<- struct{}) func() {
	if collector == nil || queue == nil {
		return func() {}
	}
	loopCtx, cancel := context.WithCancel(ctx)
	collectOnce := func() {
		if loopCtx.Err() != nil {
			return
		}
		items := collector.collect()
		if len(items) == 0 {
			return
		}
		if err := queue.push(items...); err != nil {
			log.Printf("security event queue push failed: %v", err)
		}
		if notify != nil && loopCtx.Err() == nil {
			select {
			case notify <- struct{}{}:
			default:
			}
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		collectOnce()
		tick := time.NewTicker(cfg.SecurityInterval)
		defer tick.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-tick.C:
				collectOnce()
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
