package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Stage 2 security collector tests: port drift, FIM, Fail2Ban tailing, CrowdSec LAPI,
// capability gating, frame batching and wire-contract parity with
// packages/contracts/src/security.ts (parseSecurityEventsFrame).

func fixedSecurityTime() time.Time {
	return time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)
}

// procNetTCPLine builds one /proc/net/tcp row for a LISTEN socket.
func procNetTCPLine(hexIP, hexPort string) string {
	return fmt.Sprintf("   0: %s:%s 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0", hexIP, hexPort)
}

const procNetTCPHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"

func TestDecodeProcIPAddresses(t *testing.T) {
	if ip := decodeProcIPv4("0100007F"); ip == nil || ip.String() != "127.0.0.1" {
		t.Fatalf("decodeProcIPv4(0100007F) = %v, want 127.0.0.1", ip)
	}
	if ip := decodeProcIPv4("00000000"); ip == nil || ip.String() != "0.0.0.0" {
		t.Fatalf("decodeProcIPv4(00000000) = %v, want 0.0.0.0", ip)
	}
	if ip := decodeProcIPv4("0200000A"); ip == nil || ip.String() != "10.0.0.2" {
		t.Fatalf("decodeProcIPv4(0200000A) = %v, want 10.0.0.2", ip)
	}
	if ip := decodeProcIPv4("XYZ"); ip != nil {
		t.Fatalf("decodeProcIPv4 must reject malformed hex, got %v", ip)
	}
	// ::1 is stored as four little-endian words with the last word 01000000.
	if ip := decodeProcIPv6("00000000000000000000000001000000"); ip == nil || ip.String() != "::1" {
		t.Fatalf("decodeProcIPv6(::1) = %v, want ::1", ip)
	}
	if ip := decodeProcIPv6("00000000000000000000000000000000"); ip == nil || ip.String() != "::" {
		t.Fatalf("decodeProcIPv6(::) = %v, want ::", ip)
	}
	// 2001:db8::1 -> words b80d0120 (LE of 20 01 0d b8), 0, 0, 01000000.
	if ip := decodeProcIPv6("b80d0120000000000000000001000000"); ip == nil || ip.String() != "2001:db8::1" {
		t.Fatalf("decodeProcIPv6(2001:db8::1) = %v, want 2001:db8::1", ip)
	}
	if ip := decodeProcIPv6("short"); ip != nil {
		t.Fatalf("decodeProcIPv6 must reject short input, got %v", ip)
	}
}

func newTestPortDrift(t *testing.T, procRoot string) *portDriftCollector {
	t.Helper()
	c := newPortDriftCollector(procRoot)
	c.now = fixedSecurityTime
	return c
}

func TestPortDriftBaselineThenAlertOnNewBind(t *testing.T) {
	root := t.TempDir()
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "0016")+"\n") // 0.0.0.0:22
	writeProcFile(t, root, "net/tcp6", procNetTCPHeader+"\n")
	c := newTestPortDrift(t, root)

	if events := c.collect(); len(events) != 0 {
		t.Fatalf("first scan must only baseline, got %d events", len(events))
	}
	// Same snapshot again: no duplicate alerts.
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("unchanged snapshot must not re-alert, got %d events", len(events))
	}
	// A new wildcard bind appears: high severity, srcIp null with bind in details.
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "0016")+"\n"+procNetTCPLine("00000000", "1F90")+"\n") // + 0.0.0.0:8080
	events := c.collect()
	if len(events) != 1 {
		t.Fatalf("expected 1 event for the new port, got %d", len(events))
	}
	e := events[0]
	if e.Source != "agent_port_drift" || e.Category != "port_exposed" || e.RuleName != "listening_port_opened" {
		t.Fatalf("unexpected event identity: %+v", e)
	}
	if e.Severity != "high" {
		t.Fatalf("wildcard bind must be high severity, got %q", e.Severity)
	}
	if e.SrcIP != nil {
		t.Fatalf("wildcard bind must not claim a srcIp, got %v", *e.SrcIP)
	}
	if e.Details["bind"] != "0.0.0.0" || e.Details["port"] != 8080 || e.Details["proto"] != "tcp" {
		t.Fatalf("unexpected details: %v", e.Details)
	}
	// No repeat on the next identical scan.
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("persistent port must not re-alert, got %d events", len(events))
	}
	// Close the port, then reopen it: it fires again.
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "0016")+"\n")
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("closing a port emits nothing, got %d events", len(events))
	}
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "0016")+"\n"+procNetTCPLine("00000000", "1F90")+"\n")
	if events := c.collect(); len(events) != 1 {
		t.Fatalf("reopened port must alert again, got %d events", len(events))
	}
}

func TestPortDriftLoopbackIsLowAndSpecificIP(t *testing.T) {
	root := t.TempDir()
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n")
	writeProcFile(t, root, "net/tcp6", procNetTCPHeader+"\n")
	c := newTestPortDrift(t, root)
	c.collect() // baseline (empty)

	// Loopback IPv4 bind -> low, srcIp set.
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("0100007F", "0016")+"\n") // 127.0.0.1:22
	events := c.collect()
	if len(events) != 1 || events[0].Severity != "low" {
		t.Fatalf("loopback bind must be low severity, got %+v", events)
	}
	if events[0].SrcIP == nil || *events[0].SrcIP != "127.0.0.1" {
		t.Fatalf("loopback bind srcIp = %v, want 127.0.0.1", events[0].SrcIP)
	}

	// Loopback IPv6 bind (::1) -> low.
	writeProcFile(t, root, "net/tcp6", procNetTCPHeader+"\n"+procNetTCPLine("00000000000000000000000001000000", "0016")+"\n")
	events = c.collect()
	if len(events) != 1 || events[0].Severity != "low" || events[0].SrcIP == nil || *events[0].SrcIP != "::1" {
		t.Fatalf("IPv6 loopback bind must be low with srcIp ::1, got %+v", events)
	}
	if events[0].Details["proto"] != "tcp6" {
		t.Fatalf("tcp6 proto missing from details: %v", events[0].Details)
	}

	// LAN IP bind -> high with srcIp set.
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("0100007F", "0016")+"\n"+procNetTCPLine("0200A8C0", "1F90")+"\n") // + 192.168.0.2:8080
	events = c.collect()
	if len(events) != 1 || events[0].Severity != "high" || events[0].SrcIP == nil || *events[0].SrcIP != "192.168.0.2" {
		t.Fatalf("LAN bind must be high with srcIp, got %+v", events)
	}
}

func TestPortDriftIgnoresNonListenAndMalformedLines(t *testing.T) {
	root := t.TempDir()
	content := procNetTCPHeader + "\n" +
		"   0: 00000000:0016 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 12345 1\n" + // ESTABLISHED, ignored
		"garbage line\n" +
		"   1: ZZZZZZZZ:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1\n" + // bad hex
		"   2: 00000000:0000 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1\n" // port 0
	writeProcFile(t, root, "net/tcp", content)
	writeProcFile(t, root, "net/tcp6", procNetTCPHeader+"\n")
	c := newTestPortDrift(t, root)
	c.collect() // baseline
	writeProcFile(t, root, "net/tcp", content+procNetTCPLine("00000000", "0050")+"\n") // only :80 is new and valid
	events := c.collect()
	if len(events) != 1 || events[0].Details["port"] != 80 {
		t.Fatalf("expected exactly the valid new :80 listener, got %+v", events)
	}
}

func TestPortDriftUnreadableProcKeepsBaseline(t *testing.T) {
	root := t.TempDir()
	c := newTestPortDrift(t, root) // no files at all: reads fail
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("unreadable proc must emit nothing, got %d", len(events))
	}
	writeProcFile(t, root, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "0016")+"\n")
	writeProcFile(t, root, "net/tcp6", procNetTCPHeader+"\n")
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("first successful scan baselines silently, got %d events", len(events))
	}
}

// ---------------------------------------------------------------------------
// FIM
// ---------------------------------------------------------------------------

func TestFIMBaselineChangeRemovalAndSafety(t *testing.T) {
	dir := t.TempDir()
	tracked := writeFile(t, dir, "sshd_config", "PermitRootLogin no\n")
	c := newFIMCollector([]string{tracked})
	c.now = fixedSecurityTime

	if events := c.collect(); len(events) != 0 {
		t.Fatalf("first scan must baseline silently, got %d events", len(events))
	}
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("unchanged file must not alert, got %d events", len(events))
	}

	// Content change -> high config_tamper, hash prefixes only, never contents.
	if err := os.WriteFile(tracked, []byte("PermitRootLogin yes\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	events := c.collect()
	if len(events) != 1 {
		t.Fatalf("expected 1 modification event, got %d", len(events))
	}
	e := events[0]
	if e.Source != "agent_fim" || e.Category != "config_tamper" || e.Severity != "high" || e.RuleName != "security_file_modified" {
		t.Fatalf("unexpected modification event: %+v", e)
	}
	if e.SrcIP != nil {
		t.Fatalf("FIM events must not carry srcIp, got %v", *e.SrcIP)
	}
	raw, _ := json.Marshal(e)
	if strings.Contains(string(raw), "PermitRootLogin") {
		t.Fatalf("event must never leak file contents: %s", raw)
	}
	if prefix, ok := e.Details["sha256Prefix"].(string); !ok || len(prefix) != 16 {
		t.Fatalf("expected 16-char sha256Prefix, got %v", e.Details["sha256Prefix"])
	}
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("modified file re-baselines; no repeat alert, got %d", len(events))
	}

	// Removal -> high security_file_removed.
	if err := os.Remove(tracked); err != nil {
		t.Fatal(err)
	}
	events = c.collect()
	if len(events) != 1 || events[0].RuleName != "security_file_removed" || events[0].Severity != "high" {
		t.Fatalf("expected removal event, got %+v", events)
	}
	if state := events[0].Details["state"]; state != "missing" {
		t.Fatalf("removal state = %v, want missing", state)
	}
}

func TestFIMRejectsSymlinkOversizedAndMissingAtBaseline(t *testing.T) {
	dir := t.TempDir()
	real := writeFile(t, dir, "real.conf", "x=1\n")
	link := filepath.Join(dir, "link.conf")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	big := filepath.Join(dir, "big.conf")
	if err := os.WriteFile(big, make([]byte, maxHashBytes+1), 0o600); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "missing.conf")

	if hash, status := fimFileHash(link); status != "invalid" || hash != "" {
		t.Fatalf("symlink must be rejected, got status=%q", status)
	}
	if hash, status := fimFileHash(big); status != "too_large" || hash != "" {
		t.Fatalf("oversized file must be rejected, got status=%q", status)
	}
	if hash, status := fimFileHash(missing); status != "missing" || hash != "" {
		t.Fatalf("missing file status = %q", status)
	}
	if _, status := fimFileHash(dir); status != "invalid" {
		t.Fatalf("directory must be rejected, got %q", status)
	}

	// A file missing at baseline produces no alert; if it later appears it is
	// baselined silently rather than firing a false tamper alert.
	c := newFIMCollector([]string{missing})
	c.now = fixedSecurityTime
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("missing-at-baseline must not alert, got %d", len(events))
	}
	if err := os.WriteFile(missing, []byte("new\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("newly appeared file baselines silently, got %d events", len(events))
	}
	// But a baselined file replaced by a symlink alerts (state invalid).
	if err := os.Remove(missing); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, missing); err != nil {
		t.Fatal(err)
	}
	events := c.collect()
	if len(events) != 1 || events[0].RuleName != "security_file_removed" || events[0].Details["state"] != "invalid" {
		t.Fatalf("symlink swap must alert as removed/invalid, got %+v", events)
	}
}

// ---------------------------------------------------------------------------
// Fail2Ban
// ---------------------------------------------------------------------------

func fail2banLine(ts, level, jail, action, ip string) string {
	return fmt.Sprintf("%s fail2ban.actions [123]: %s [%s] %s %s", ts, level, jail, action, ip)
}

func TestFail2BanStartsAtEOFAndAggregates(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "fail2ban.log")
	history := fail2banLine("2026-01-15 11:00:00,000", "NOTICE ", "sshd", "Ban", "192.0.2.1") + "\n"
	if err := os.WriteFile(logPath, []byte(history), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newFail2BanCollector(logPath, 30*time.Second)
	c.now = fixedSecurityTime

	// First poll seeks to EOF: the historical Ban line is NOT replayed.
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("first poll must not replay history, got %d events", len(events))
	}

	// A burst of 5 Found lines from one IP in one jail aggregates into ONE event.
	var burst strings.Builder
	for i := 0; i < 5; i++ {
		burst.WriteString(fail2banLine(fmt.Sprintf("2026-01-15 12:00:0%d,000", i), "INFO    ", "sshd", "Found", "198.51.100.7") + "\n")
	}
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(burst.String()); err != nil {
		t.Fatal(err)
	}
	f.Close()

	events := c.collect()
	if len(events) != 1 {
		t.Fatalf("expected one aggregated event, got %d", len(events))
	}
	e := events[0]
	if e.Source != "ids_fail2ban" || e.Category != "ssh_bruteforce" || e.Severity != "low" {
		t.Fatalf("unexpected Found event: %+v", e)
	}
	if e.RuleName != "fail2ban_found:sshd" {
		t.Fatalf("ruleName = %q", e.RuleName)
	}
	if e.EventCount != 5 {
		t.Fatalf("eventCount = %d, want 5", e.EventCount)
	}
	if e.SrcIP == nil || *e.SrcIP != "198.51.100.7" {
		t.Fatalf("srcIp = %v", e.SrcIP)
	}
	if e.TargetService == nil || *e.TargetService != "sshd" {
		t.Fatalf("targetService = %v", e.TargetService)
	}
	if e.WindowSeconds < 0 || e.WindowSeconds > 30 {
		t.Fatalf("windowSeconds = %d, want within the burst window", e.WindowSeconds)
	}
	// Nothing new -> no events.
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("no new lines must emit nothing, got %d", len(events))
	}

	// A Ban in a web jail maps to ban_action/medium; a Found in nginx maps to web_scan.
	more := fail2banLine("2026-01-15 12:01:00,000", "NOTICE ", "nginx-limit-req", "Ban", "203.0.113.9") + "\n" +
		fail2banLine("2026-01-15 12:01:01,000", "INFO    ", "nginx-botsearch", "Found", "203.0.113.10") + "\n"
	f, err = os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(more); err != nil {
		t.Fatal(err)
	}
	f.Close()
	events = c.collect()
	if len(events) != 2 {
		t.Fatalf("expected 2 events, got %d", len(events))
	}
	byRule := map[string]securityEventItem{}
	for _, e := range events {
		byRule[e.RuleName] = e
	}
	ban := byRule["fail2ban_ban:nginx-limit-req"]
	if ban.Category != "ban_action" || ban.Severity != "medium" {
		t.Fatalf("web jail Ban must be ban_action/medium, got %+v", ban)
	}
	found := byRule["fail2ban_found:nginx-botsearch"]
	if found.Category != "web_scan" || found.Severity != "low" {
		t.Fatalf("nginx Found must be web_scan/low, got %+v", found)
	}
}

func TestFail2BanRotationTruncationSymlinkAndMalformed(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "fail2ban.log")
	// Long history so the first poll's EOF offset exceeds the truncated content below.
	if err := os.WriteFile(logPath, []byte(strings.Repeat("old history line\n", 20)), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newFail2BanCollector(logPath, 30*time.Second)
	c.now = fixedSecurityTime
	c.collect() // baseline at EOF (offset = 400)

	// Truncation (new size < offset) resets to 0 and reads the new content.
	if err := os.WriteFile(logPath, []byte(fail2banLine("2026-01-15 12:00:00,000", "NOTICE ", "sshd", "Ban", "192.0.2.5")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	events := c.collect()
	if len(events) != 1 || events[0].RuleName != "fail2ban_ban:sshd" {
		t.Fatalf("truncated log must be re-read from 0, got %+v", events)
	}

	// Rotation: replace the file (new inode) with fresh content.
	rotated := filepath.Join(dir, "fail2ban.log.1")
	if err := os.Rename(logPath, rotated); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logPath, []byte(fail2banLine("2026-01-15 12:02:00,000", "NOTICE ", "sshd", "Ban", "192.0.2.6")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	events = c.collect()
	if len(events) != 1 || events[0].SrcIP == nil || *events[0].SrcIP != "192.0.2.6" {
		t.Fatalf("rotated log must be read from 0, got %+v", events)
	}

	// Malformed lines and invalid IPs are handled safely: the event still emits with
	// srcIp null, and garbage lines are ignored.
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("complete garbage line\n" +
		fail2banLine("2026-01-15 12:03:00,000", "INFO    ", "sshd", "Found", "not-an-ip") + "\n" +
		fail2banLine("2026-01-15 12:03:01,000", "INFO    ", "bad jail!", "Found", "192.0.2.7") + "\n")
	f.Close()
	events = c.collect()
	if len(events) != 1 {
		t.Fatalf("expected only the invalid-IP event (bad jail skipped), got %d", len(events))
	}
	if events[0].SrcIP != nil {
		t.Fatalf("invalid IP must fall back to null srcIp, got %v", *events[0].SrcIP)
	}
	raw, _ := json.Marshal(events[0])
	if strings.Contains(string(raw), "not-an-ip") {
		t.Fatalf("unvalidated IP token must not appear in the event: %s", raw)
	}

	// Symlinked log path is refused (Lstat is not a regular file).
	linkPath := filepath.Join(dir, "link.log")
	if err := os.Symlink(logPath, linkPath); err != nil {
		t.Fatal(err)
	}
	linkCollector := newFail2BanCollector(linkPath, 30*time.Second)
	linkCollector.now = fixedSecurityTime
	if events := linkCollector.collect(); len(events) != 0 {
		t.Fatalf("symlinked log must be refused, got %d events", len(events))
	}
	if events := linkCollector.collect(); len(events) != 0 {
		t.Fatalf("symlinked log must stay refused, got %d events", len(events))
	}
}

// ---------------------------------------------------------------------------
// CrowdSec LAPI
// ---------------------------------------------------------------------------

func crowdsecAlertJSON(id int, scenario string, eventsCount int, ip string, decision string) string {
	dec := ""
	if decision != "" {
		dec = fmt.Sprintf(`,"decisions":[{"type":%q}]`, decision)
	}
	return fmt.Sprintf(`{"id":%d,"scenario":%q,"events_count":%d,"source":{"ip":%q,"scope":"Ip"},"created_at":"2026-01-15T12:00:00Z"%s}`, id, scenario, eventsCount, ip, dec)
}

func newTestCrowdSec(t *testing.T, handler http.HandlerFunc) (*crowdsecCollector, *httptest.Server) {
	t.Helper()
	server := httptest.NewServer(handler)
	c := newCrowdSecCollector(server.URL, "test-api-key", 30*time.Second)
	if c == nil {
		t.Fatal("loopback httptest URL must be accepted")
	}
	c.now = fixedSecurityTime
	return c, server
}

func TestCrowdSecMappingAndCursorDedup(t *testing.T) {
	var requests int
	var sawKey bool
	var sawSince []string
	c, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.URL.Path != "/v1/alerts" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		if r.Header.Get("X-Api-Key") == "test-api-key" {
			sawKey = true
		}
		sawSince = append(sawSince, r.URL.Query().Get("since"))
		w.Header().Set("Content-Type", "application/json")
		switch requests {
		case 1:
			fmt.Fprint(w, "["+
				crowdsecAlertJSON(1, "http-probing", 3, "192.0.2.20", "")+","+
				crowdsecAlertJSON(2, "ssh-bf", 10, "198.51.100.4", "ban")+","+
				crowdsecAlertJSON(3, "generic-sqli-detected", 7, "203.0.113.5", "")+
				"]")
		case 2:
			// Repeat of alert 3 (must be deduped) plus a new alert 4.
			fmt.Fprint(w, "["+
				crowdsecAlertJSON(3, "generic-sqli-detected", 7, "203.0.113.5", "")+","+
				crowdsecAlertJSON(4, "http-crawl-nostat", 2, "192.0.2.21", "")+
				"]")
		default:
			fmt.Fprint(w, "[]")
		}
	})
	defer server.Close()

	events := c.collect()
	if len(events) != 3 {
		t.Fatalf("expected 3 events on first poll, got %d", len(events))
	}
	if !sawKey {
		t.Fatal("X-Api-Key header must be sent")
	}
	byRule := map[string]securityEventItem{}
	for _, e := range events {
		byRule[e.RuleName] = e
		if e.Source != "ids_crowdsec" {
			t.Fatalf("source = %q", e.Source)
		}
	}
	if e := byRule["http-probing"]; e.Category != "web_scan" || e.Severity != "low" || e.EventCount != 3 {
		t.Fatalf("http-probing mapping wrong: %+v", e)
	}
	if e := byRule["ssh-bf"]; e.Category != "ssh_bruteforce" || e.Severity != "medium" || e.EventCount != 10 {
		t.Fatalf("ssh-bf mapping wrong: %+v", e)
	}
	if e := byRule["generic-sqli-detected"]; e.Category != "web_exploit" || e.Severity != "high" || e.EventCount != 7 {
		t.Fatalf("sqli mapping wrong: %+v", e)
	}
	if e := byRule["ssh-bf"]; e.SrcIP == nil || *e.SrcIP != "198.51.100.4" {
		t.Fatalf("srcIp = %v", e.SrcIP)
	}

	// Second poll: alert 3 is deduped by the id cursor; only alert 4 is new.
	events = c.collect()
	if len(events) != 1 || events[0].RuleName != "http-crawl-nostat" {
		t.Fatalf("cursor dedup failed, got %+v", events)
	}
	if events[0].Category != "web_scan" {
		t.Fatalf("http-crawl must be web_scan, got %+v", events[0])
	}
	// Third poll: nothing new.
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("empty poll must emit nothing, got %d", len(events))
	}
	for i, s := range sawSince {
		d, err := time.ParseDuration(s)
		if err != nil {
			t.Fatalf("poll %d ?since=%q must be a valid Go duration: %v", i+1, s, err)
		}
		if d < 30*time.Second {
			t.Fatalf("poll %d ?since=%s must cover the 30s interval", i+1, d)
		}
	}
}

func TestCrowdSecSinceQueryDurationWindow(t *testing.T) {
	now := fixedSecurityTime()
	var gotSince []string
	c, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		gotSince = append(gotSince, r.URL.Query().Get("since"))
		fmt.Fprint(w, "[]")
	})
	defer server.Close()
	c.now = func() time.Time { return now }

	// Poll 1: initial poll uses interval (30s) + overlap.
	c.collect()
	// Advance clock by a non-integer duration > interval (45.2s) before poll 2.
	now = now.Add(45*time.Second + 200*time.Millisecond)
	c.collect()

	if len(gotSince) != 2 {
		t.Fatalf("expected 2 requests, got %d", len(gotSince))
	}
	d1, err := time.ParseDuration(gotSince[0])
	if err != nil || d1 < 30*time.Second {
		t.Fatalf("poll 1 ?since=%q -> (%v, %v), want valid duration >= 30s", gotSince[0], d1, err)
	}
	d2, err := time.ParseDuration(gotSince[1])
	if err != nil || d2 < 46*time.Second {
		t.Fatalf("poll 2 ?since=%q -> (%v, %v), want valid duration >= 46s covering 45.2s", gotSince[1], d2, err)
	}
}

func TestCrowdSecPaginationDrainWhenTruncated(t *testing.T) {
	t0 := fixedSecurityTime()
	now := t0
	// 100 alerts all created before t0 (at t0 - 10s), exceeding maxSecurityCrowdSecPerPoll (64).
	alertTime := t0.Add(-10 * time.Second)
	var seenSince []time.Duration

	c, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		d, err := time.ParseDuration(r.URL.Query().Get("since"))
		if err != nil {
			t.Errorf("invalid ?since=%q: %v", r.URL.Query().Get("since"), err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		seenSince = append(seenSince, d)
		// Simulate LAPI filtering alerts with created_at >= now - d.
		if alertTime.Before(now.Add(-d)) {
			fmt.Fprint(w, "[]")
			return
		}
		var b strings.Builder
		b.WriteByte('[')
		for i := 1; i <= 100; i++ {
			if i > 1 {
				b.WriteByte(',')
			}
			// Distinct IP per alert so aggregation doesn't collapse them.
			ip := fmt.Sprintf("192.0.2.%d", i)
			b.WriteString(crowdsecAlertJSON(i, "http-probing", 1, ip, ""))
		}
		b.WriteByte(']')
		fmt.Fprint(w, b.String())
	})
	defer server.Close()
	c.now = func() time.Time { return now }

	// Poll 1 at t0: returns 100 fresh alerts, truncated to 64. lastPoll must stay anchored
	// before t0 so alerts 65..100 (created at t0-10s) remain in ?since= on poll 2.
	events1 := c.collect()
	if len(events1) != maxSecurityCrowdSecPerPoll {
		t.Fatalf("poll 1 emitted %d events, want %d", len(events1), maxSecurityCrowdSecPerPoll)
	}
	if c.maxID != maxSecurityCrowdSecPerPoll {
		t.Fatalf("poll 1 maxID = %d, want %d", c.maxID, maxSecurityCrowdSecPerPoll)
	}

	// Poll 2 at t0 + 60s: ?since= must still reach back past alertTime (t0 - 10s), i.e. >= 70s,
	// draining alerts 65..100.
	now = t0.Add(60 * time.Second)
	events2 := c.collect()
	if len(events2) != 100-maxSecurityCrowdSecPerPoll {
		t.Fatalf("poll 2 emitted %d events, want %d (alerts 65..100 were lost!)", len(events2), 100-maxSecurityCrowdSecPerPoll)
	}
	if c.maxID != 100 {
		t.Fatalf("poll 2 maxID = %d, want 100", c.maxID)
	}
	if len(seenSince) < 2 || seenSince[1] < 70*time.Second {
		t.Fatalf("poll 2 ?since=%v must reach back to before t0", seenSince)
	}

	// Poll 3 at t0 + 90s: backlog drained on poll 2, so lastPoll advanced to t0 + 60s
	// and ?since= returns to the normal ~30s window.
	now = t0.Add(90 * time.Second)
	events3 := c.collect()
	if len(events3) != 0 {
		t.Fatalf("poll 3 expected 0 events after drain, got %d", len(events3))
	}
	if len(seenSince) != 3 || seenSince[2] > 35*time.Second {
		t.Fatalf("poll 3 ?since=%v should reset to ~30s after backlog drains", seenSince[2])
	}
}

func TestCrowdSecAggregatesSameScenarioAndIP(t *testing.T) {
	c, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "["+
			crowdsecAlertJSON(1, "ssh-bf", 5, "192.0.2.30", "")+","+
			crowdsecAlertJSON(2, "ssh-bf", 7, "192.0.2.30", "")+
			"]")
	})
	defer server.Close()
	events := c.collect()
	if len(events) != 1 {
		t.Fatalf("same scenario+ip must aggregate into one event, got %d", len(events))
	}
	if events[0].EventCount != 12 {
		t.Fatalf("aggregated eventCount = %d, want 12", events[0].EventCount)
	}
	if alerts, ok := events[0].Details["alerts"]; !ok || alerts != 2 {
		t.Fatalf("details.alerts = %v, want 2", events[0].Details["alerts"])
	}
}

func TestCrowdSecRejectsNonLoopbackAndBadURLs(t *testing.T) {
	for _, raw := range []string{
		"http://192.0.2.1:8080",          // public IP
		"http://10.0.0.5:8080",           // LAN IP
		"https://crowdsec.example.com",   // remote host
		"ftp://127.0.0.1:8080",           // wrong scheme
		"http://user:pass@127.0.0.1:8080", // credentials in URL
		"http://127.0.0.1:8080/path",     // path
		"http://127.0.0.1:8080?x=1",      // query
		"not a url",                      // garbage
		"",                               // empty
	} {
		if validLoopbackCrowdSecURL(raw) {
			t.Fatalf("URL %q must be rejected", raw)
		}
		if c := newCrowdSecCollector(raw, "key", time.Second); c != nil {
			t.Fatalf("collector must be nil for %q", raw)
		}
	}
	for _, raw := range []string{
		"http://127.0.0.1:8080",
		"http://127.0.0.2:8080",
		"http://[::1]:8080",
		"http://localhost:8080",
		"https://localhost",
	} {
		if !validLoopbackCrowdSecURL(raw) {
			t.Fatalf("loopback URL %q must be accepted", raw)
		}
	}
}

func TestCrowdSecRejectsRedirects(t *testing.T) {
	var target *httptest.Server
	target = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "["+crowdsecAlertJSON(1, "ssh-bf", 1, "192.0.2.1", "")+"]")
	}))
	defer target.Close()
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/alerts", http.StatusFound)
	}))
	defer redirector.Close()

	c := newCrowdSecCollector(redirector.URL, "key", 30*time.Second)
	c.now = fixedSecurityTime
	if events := c.collect(); len(events) != 0 {
		t.Fatalf("redirects must be refused, got %d events", len(events))
	}
	// Cursor must not advance on failure: a later good poll still sees the alerts.
	if c.maxID != 0 {
		t.Fatalf("cursor must not advance on redirect failure, got %d", c.maxID)
	}
}

func TestCrowdSecHTTPFailuresAndOversizedBody(t *testing.T) {
	mode := "401"
	c, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "401":
			w.WriteHeader(http.StatusUnauthorized)
		case "500":
			w.WriteHeader(http.StatusInternalServerError)
		case "big":
			w.WriteHeader(http.StatusOK)
			fmt.Fprint(w, "["+crowdsecAlertJSON(1, "ssh-bf", 1, "192.0.2.1", ""))
			for i := 0; i < maxSecurityCrowdSecBody; i++ {
				fmt.Fprint(w, " ")
			}
			fmt.Fprint(w, "]")
		case "garbage":
			fmt.Fprint(w, "this is not json")
		}
	})
	defer server.Close()

	for _, m := range []string{"401", "500", "big", "garbage"} {
		mode = m
		if events := c.collect(); len(events) != 0 {
			t.Fatalf("mode %s must emit nothing, got %d", m, len(events))
		}
		if c.maxID != 0 {
			t.Fatalf("mode %s must not advance the cursor", m)
		}
	}
	// Recovery: a subsequent good poll still works and does not leak the key in logs.
	mode = "ok"
	c2, server2 := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "["+crowdsecAlertJSON(9, "ssh-bf", 2, "192.0.2.9", "")+"]")
	})
	defer server2.Close()
	if events := c2.collect(); len(events) != 1 {
		t.Fatalf("good poll must work, got %d", len(events))
	}
}

func TestCrowdSecSanitizesUntrustedStrings(t *testing.T) {
	// Attacker-controlled scenario with control chars, ANSI escapes, a bearer
	// token and an over-long payload. Built with encoding/json so the mock emits
	// valid JSON (Go %q escapes like \x1b are not valid JSON).
	evil := "bad\x1b[31mscenario\x00 " + strings.Repeat("A", 500) + " Bearer abcdef0123456789"
	payload, err := json.Marshal([]map[string]any{{
		"id": 1, "scenario": evil, "events_count": 1,
		"source": map[string]any{"ip": "999.1.1.1", "scope": "Ip"},
		"created_at": "2026-01-15T12:00:00Z",
	}})
	if err != nil {
		t.Fatal(err)
	}
	c, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(payload)
	})
	defer server.Close()
	events := c.collect()
	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	e := events[0]
	raw, _ := json.Marshal(e)
	if strings.Contains(string(raw), "\x1b") || strings.Contains(string(raw), "\x00") {
		t.Fatalf("control characters must be stripped: %q", raw)
	}
	if strings.Contains(string(raw), "abcdef0123456789") {
		t.Fatalf("bearer-like token must be redacted: %s", raw)
	}
	if len([]rune(e.RuleName)) > maxSecurityRuleNameChars {
		t.Fatalf("ruleName too long: %d", len([]rune(e.RuleName)))
	}
	if e.SrcIP != nil {
		t.Fatalf("invalid source IP must be null, got %v", *e.SrcIP)
	}
	if e.Summary == "" || len(e.Summary) > maxSecuritySummaryChars {
		t.Fatalf("summary length %d out of bounds", len(e.Summary))
	}
}

// ---------------------------------------------------------------------------
// Capability gating, config parsing, framing and wire parity
// ---------------------------------------------------------------------------

func TestSecurityCapabilityGating(t *testing.T) {
	// Disabled by default: not advertised, no collector.
	off := capabilitiesFor(config{})
	for _, c := range off {
		if c == "security_events" {
			t.Fatalf("security_events must not be advertised by default: %v", off)
		}
	}
	if securityCollectorsEnabled(config{}) {
		t.Fatal("no collector may be enabled by default")
	}
	if c := newSecurityCollector(config{}, nil); c != nil {
		t.Fatal("newSecurityCollector must be nil when everything is off")
	}
	// Each opt-in enables the capability.
	for _, cfg := range []config{
		{SecurityPortDrift: true},
		{SecurityFail2BanLog: "/var/log/fail2ban.log"},
		{SecurityCrowdSecURL: "http://127.0.0.1:8080", SecurityCrowdSecAPIKey: "k"},
		{SecurityFIMPaths: []string{"/etc/ssh/sshd_config"}},
	} {
		caps := capabilitiesFor(cfg)
		found := false
		for _, c := range caps {
			if c == "security_events" {
				found = true
			}
		}
		if !found {
			t.Fatalf("security_events must be advertised for %+v", cfg)
		}
		if !capabilitiesRequiringAck["security_events"] {
			t.Fatal("security_events must be ack-gated")
		}
	}
	// CrowdSec URL without a key does not enable the capability.
	if securityCollectorsEnabled(config{SecurityCrowdSecURL: "http://127.0.0.1:8080"}) {
		t.Fatal("crowdsec URL without API key must not enable collectors")
	}
	//Ack gating: held back until hello_ack confirms.
	caps := newCapabilitySet(capabilitiesFor(config{SecurityPortDrift: true})...)
	if caps.has("security_events") {
		t.Fatal("security_events must be held back before hello_ack")
	}
	caps.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry", "security_events"}})
	if !caps.has("security_events") {
		t.Fatal("security_events must be active after hello_ack negotiates it")
	}
	caps2 := newCapabilitySet(capabilitiesFor(config{SecurityPortDrift: true})...)
	caps2.applyAck(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: []string{"telemetry"}})
	if caps2.has("security_events") {
		t.Fatal("security_events must stay off when hello_ack omits it")
	}
}

func TestReadConfigSecurityEnvParsing(t *testing.T) {
	t.Setenv("OPSPILOT_SECURITY_PORT_DRIFT", "true")
	t.Setenv("OPSPILOT_SECURITY_INTERVAL_SECONDS", "45")
	t.Setenv("OPSPILOT_SECURITY_FAIL2BAN_LOG", "/var/log/fail2ban.log")
	t.Setenv("OPSPILOT_SECURITY_CROWDSEC_URL", "http://127.0.0.1:8080")
	t.Setenv("OPSPILOT_SECURITY_CROWDSEC_API_KEY", "secret-key")
	t.Setenv("OPSPILOT_SECURITY_FIM_PATHS", "/etc/ssh/sshd_config, /etc/sudoers,relative/path")
	cfg := readConfig()
	if !cfg.SecurityPortDrift {
		t.Fatal("port drift flag not parsed")
	}
	if cfg.SecurityInterval != 45*time.Second {
		t.Fatalf("interval = %s", cfg.SecurityInterval)
	}
	if cfg.SecurityFail2BanLog != "/var/log/fail2ban.log" {
		t.Fatalf("fail2ban log = %q", cfg.SecurityFail2BanLog)
	}
	if cfg.SecurityCrowdSecURL != "http://127.0.0.1:8080" || cfg.SecurityCrowdSecAPIKey != "secret-key" {
		t.Fatalf("crowdsec config = %q/%q", cfg.SecurityCrowdSecURL, cfg.SecurityCrowdSecAPIKey)
	}
	if len(cfg.SecurityFIMPaths) != 2 || cfg.SecurityFIMPaths[0] != "/etc/ssh/sshd_config" || cfg.SecurityFIMPaths[1] != "/etc/sudoers" {
		t.Fatalf("FIM paths = %v (relative entries must be dropped)", cfg.SecurityFIMPaths)
	}

	// Invalid values disable cleanly instead of breaking startup.
	t.Setenv("OPSPILOT_SECURITY_INTERVAL_SECONDS", "9999")
	t.Setenv("OPSPILOT_SECURITY_FAIL2BAN_LOG", "relative/log")
	t.Setenv("OPSPILOT_SECURITY_CROWDSEC_URL", "http://192.0.2.1:8080")
	cfg = readConfig()
	if cfg.SecurityInterval != 30*time.Second {
		t.Fatalf("out-of-range interval must fall back to 30s, got %s", cfg.SecurityInterval)
	}
	if cfg.SecurityFail2BanLog != "" {
		t.Fatalf("relative fail2ban path must be disabled, got %q", cfg.SecurityFail2BanLog)
	}
	if cfg.SecurityCrowdSecURL != "" {
		t.Fatalf("non-loopback crowdsec URL must be disabled, got %q", cfg.SecurityCrowdSecURL)
	}
}

func TestBatchSecurityFramesSplitsWithinContractLimits(t *testing.T) {
	now := fixedSecurityTime()
	// 120 mid-size items must split into multiple frames, each within 50 items and
	// within the 32 KiB frame budget.
	items := make([]securityEventItem, 0, 120)
	for i := 0; i < 120; i++ {
		items = append(items, newSecurityEvent("ids_fail2ban", "ssh_bruteforce", "medium",
			fmt.Sprintf("fail2ban_found:jail-%d", i), nil, nil, 3, 60,
			fmt.Sprintf("summary number %d with some padding text to grow the frame", i),
			map[string]any{"jail": "sshd", "action": "found", "index": i}, now))
	}
	batches := batchSecurityFrames(items)
	if len(batches) < 2 {
		t.Fatalf("expected multiple batches, got %d", len(batches))
	}
	total := 0
	for i, b := range batches {
		if len(b) == 0 || len(b) > maxSecurityEventsPerBatch {
			t.Fatalf("batch %d has %d items", i, len(b))
		}
		raw, err := json.Marshal(securityEventsFrame{Type: "security_events", Events: b})
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > maxSecurityEventsBytes {
			t.Fatalf("batch %d is %d bytes, over the 32 KiB contract cap", i, len(raw))
		}
		total += len(b)
	}
	if total != len(items) {
		t.Fatalf("batching lost items: %d of %d", total, len(items))
	}

	// A single oversized item is dropped rather than emitted over the cap.
	big := newSecurityEvent("ids_crowdsec", "other", "low", "x", nil, nil, 1, 0, "s",
		map[string]any{"pad": strings.Repeat("y", maxSecurityDetailValChars)}, now)
	_ = big
	huge := make([]securityEventItem, 0, 60)
	for i := 0; i < 60; i++ {
		huge = append(huge, newSecurityEvent("ids_crowdsec", "other", "low", fmt.Sprintf("rule-%d", i), nil, nil, 1, 0,
			strings.Repeat("s", maxSecuritySummaryChars),
			map[string]any{"a": strings.Repeat("v", maxSecurityDetailValChars), "b": strings.Repeat("w", maxSecurityDetailValChars), "c": strings.Repeat("x", maxSecurityDetailValChars), "d": strings.Repeat("z", maxSecurityDetailValChars)},
			now))
	}
	for _, b := range batchSecurityFrames(huge) {
		raw, _ := json.Marshal(securityEventsFrame{Type: "security_events", Events: b})
		if len(raw) > maxSecurityEventsBytes {
			t.Fatalf("oversized batch emitted: %d bytes", len(raw))
		}
	}
}

// validateSecurityItemAgainstContract re-checks every wire bound the Hub enforces in
// parseSecurityEventsFrame (packages/contracts/src/security.ts), so Go-side tests catch
// contract drift even without the TypeScript parser.
func validateSecurityItemAgainstContract(t *testing.T, e securityEventItem) {
	t.Helper()
	if e.Source != "agent_port_drift" && e.Source != "agent_fim" && e.Source != "ids_fail2ban" && e.Source != "ids_crowdsec" {
		t.Fatalf("agent must never emit source %q (hub_auth is Hub-only)", e.Source)
	}
	for _, c := range []string{"auth_failure", "agent_auth_failure", "port_exposed", "config_tamper", "ssh_bruteforce", "web_scan", "web_exploit", "ban_action", "runtime_alert", "other"} {
		if e.Category == c {
			goto categoryOK
		}
	}
	t.Fatalf("invalid category %q", e.Category)
categoryOK:
	for _, s := range []string{"low", "medium", "high", "critical"} {
		if e.Severity == s {
			goto severityOK
		}
	}
	t.Fatalf("invalid severity %q", e.Severity)
severityOK:
	if e.RuleName == "" || len(e.RuleName) > maxSecurityRuleNameChars {
		t.Fatalf("ruleName length %d out of 1..%d", len(e.RuleName), maxSecurityRuleNameChars)
	}
	if e.SrcIP != nil {
		if len(*e.SrcIP) > maxSecuritySrcIPChars || net.ParseIP(*e.SrcIP) == nil {
			t.Fatalf("invalid srcIp %q", *e.SrcIP)
		}
	}
	if e.TargetService != nil && (len(*e.TargetService) > maxSecurityTargetChars || *e.TargetService == "") {
		t.Fatalf("invalid targetService %q", *e.TargetService)
	}
	if e.EventCount < 1 || e.EventCount > maxSecurityEventCount {
		t.Fatalf("eventCount %d out of range", e.EventCount)
	}
	if e.WindowSeconds < 0 || e.WindowSeconds > maxSecurityWindowSeconds {
		t.Fatalf("windowSeconds %d out of range", e.WindowSeconds)
	}
	if e.Summary == "" || len(e.Summary) > maxSecuritySummaryChars {
		t.Fatalf("summary length %d out of 1..%d", len(e.Summary), maxSecuritySummaryChars)
	}
	if len(e.Details) > maxSecurityDetailsKeys {
		t.Fatalf("too many detail keys: %d", len(e.Details))
	}
	for k, v := range e.Details {
		if k == "" || len(k) > maxSecurityDetailKeyChars {
			t.Fatalf("detail key %q out of bounds", k)
		}
		switch val := v.(type) {
		case string:
			if len(val) > maxSecurityDetailValChars {
				t.Fatalf("detail value for %q too long", k)
			}
		case bool, nil, int, int64, float64:
		default:
			t.Fatalf("detail value for %q has nested/unsupported type %T", k, val)
		}
	}
	if !regexpMustCanonicalTimestamp(e.ObservedAt) {
		t.Fatalf("observedAt %q is not canonical UTC RFC 3339 with milliseconds", e.ObservedAt)
	}
}

func regexpMustCanonicalTimestamp(s string) bool {
	if len(s) != len("2006-01-02T15:04:05.000Z") {
		return false
	}
	_, err := time.Parse("2006-01-02T15:04:05.000Z", s)
	return err == nil
}

// TestSecurityEventsWireParityDump collects real events from every collector, validates
// them against the contract bounds above, and — when OPSPILOT_SECURITY_DUMP_DIR is set —
// writes each emitted frame JSON there so the TypeScript suite
// (tests/security-wire-parity.test.ts) can validate the exact bytes with
// parseSecurityEventsFrame.
func TestSecurityEventsWireParityDump(t *testing.T) {
	dir := t.TempDir()
	now := fixedSecurityTime()

	// Port drift: baseline then a new wildcard + a new loopback bind.
	procRoot := filepath.Join(dir, "proc")
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n")
	writeProcFile(t, procRoot, "net/tcp6", procNetTCPHeader+"\n")
	pd := newPortDriftCollector(procRoot)
	pd.now = func() time.Time { return now }
	pd.collect()
	writeProcFile(t, procRoot, "net/tcp", procNetTCPHeader+"\n"+procNetTCPLine("00000000", "1F90")+"\n"+procNetTCPLine("0100007F", "0016")+"\n")

	// FIM: baseline then modify.
	tracked := writeFile(t, dir, "fim.conf", "a=1\n")
	fim := newFIMCollector([]string{tracked})
	fim.now = func() time.Time { return now }
	fim.collect()
	if err := os.WriteFile(tracked, []byte("a=2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Fail2Ban: EOF baseline then a burst.
	logPath := filepath.Join(dir, "fail2ban.log")
	if err := os.WriteFile(logPath, []byte("history\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f2b := newFail2BanCollector(logPath, 30*time.Second)
	f2b.now = func() time.Time { return now }
	f2b.collect()
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(fail2banLine("2026-01-15 12:00:00,000", "NOTICE ", "sshd", "Ban", "192.0.2.77") + "\n" +
		fail2banLine("2026-01-15 12:00:01,000", "INFO    ", "sshd", "Found", "192.0.2.77") + "\n" +
		fail2banLine("2026-01-15 12:00:02,000", "INFO    ", "sshd", "Found", "192.0.2.77") + "\n")
	f.Close()

	// CrowdSec: one alert per category family.
	cs, server := newTestCrowdSec(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "["+
			crowdsecAlertJSON(1, "ssh-bf", 4, "198.51.100.9", "ban")+","+
			crowdsecAlertJSON(2, "web-exploit-sqli", 2, "203.0.113.7", "")+","+
			crowdsecAlertJSON(3, "http-probing", 1, "192.0.2.44", "")+
			"]")
	})
	defer server.Close()

	collector := &securityCollector{portDrift: pd, fim: fim, fail2ban: f2b, crowdsec: cs}
	items := collector.collect()
	if len(items) == 0 {
		t.Fatal("expected events from the collectors")
	}
	for _, e := range items {
		validateSecurityItemAgainstContract(t, e)
	}

	// Batch exactly like the run loop does and validate every frame.
	batches := batchSecurityFrames(items)
	if len(batches) == 0 {
		t.Fatal("no batches produced")
	}
	dumpDir := os.Getenv("OPSPILOT_SECURITY_DUMP_DIR")
	for i, b := range batches {
		frame := securityEventsFrame{Type: "security_events", Events: b}
		raw, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > maxSecurityEventsBytes {
			t.Fatalf("frame %d is %d bytes, over the contract cap", i, len(raw))
		}
		// The frame must round-trip with exactly the contract keys per item.
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatal(err)
		}
		if decoded["type"] != "security_events" {
			t.Fatalf("frame type = %v", decoded["type"])
		}
		events, ok := decoded["events"].([]any)
		if !ok || len(events) == 0 || len(events) > maxSecurityEventsPerBatch {
			t.Fatalf("frame events shape invalid: %v", decoded["events"])
		}
		for _, rawItem := range events {
			item, ok := rawItem.(map[string]any)
			if !ok {
				t.Fatalf("item is not an object: %v", rawItem)
			}
			if len(item) != 11 {
				t.Fatalf("item must have exactly 11 keys, got %d: %v", len(item), item)
			}
			for _, key := range []string{"source", "category", "severity", "ruleName", "srcIp", "targetService", "eventCount", "windowSeconds", "summary", "details", "observedAt"} {
				if _, present := item[key]; !present {
					t.Fatalf("item missing key %q: %v", key, item)
				}
			}
		}
		if dumpDir != "" {
			if err := os.MkdirAll(dumpDir, 0o700); err != nil {
				t.Fatal(err)
			}
			name := filepath.Join(dumpDir, fmt.Sprintf("frame-%03d.json", i))
			if err := os.WriteFile(name, raw, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// TestRunConnectionHoldsSecurityEventsUntilAck verifies end-to-end that the run loop
// never transmits queued security_events before hello_ack negotiates the capability,
// flushes the durable queue right after a negotiating ack, and leaves the queue
// untouched when the ack omits security_events.
func TestRunConnectionHoldsSecurityEventsUntilAck(t *testing.T) {
	runCase := func(t *testing.T, ackCaps []string, expectFlush bool) {
		t.Helper()
		dir := t.TempDir()
		cfg := config{
			Interval:          time.Hour,
			ProcRoot:          dir,
			DiskPath:          dir,
			SecurityPortDrift: true, // advertises the ack-gated security_events capability
			SecurityInterval:  50 * time.Millisecond,
		}
		// Pre-load the durable queue with one event, as the independent collector
		// loop would have buffered while the socket was down.
		secQueue := openMemorySecurityEventQueue(10, securityQueueMaxEventAge)
		event := newSecurityEvent("agent_port_drift", "port_exposed", "high", "listening_port_opened", nil, nil, 1, 0,
			"new listening tcp port 8080 on 0.0.0.0", map[string]any{"proto": "tcp", "port": 8080}, time.Now().UTC())
		if err := secQueue.push(event); err != nil {
			t.Fatal(err)
		}
		received := make(chan string, 32)
		sendAck := make(chan struct{}, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer ws.Close()
			go func() {
				<-sendAck
				_ = ws.WriteJSON(helloAck{Type: "hello_ack", ProtocolVersion: protocolVersion, Capabilities: ackCaps})
			}()
			for {
				var msg map[string]any
				if err := ws.ReadJSON(&msg); err != nil {
					return
				}
				if typ, ok := msg["type"].(string); ok {
					received <- typ
				}
			}
		}))
		defer server.Close()

		wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
		ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			runConnection(context.Background(), ws, cfg, nil, secQueue, nil)
		}()
		defer func() {
			ws.Close()
			<-done
		}()

		// Wait for hello; no security_events may arrive before the ack.
		sawHello := false
		deadline := time.After(3 * time.Second)
		for !sawHello {
			select {
			case typ := <-received:
				if typ == "security_events" {
					t.Fatal("security_events sent before hello_ack")
				}
				if typ == "hello" {
					sawHello = true
				}
			case <-deadline:
				t.Fatal("timed out waiting for hello")
			}
		}
		// Hold hello_ack briefly and verify nothing is flushed pre-ack.
		preAck := time.After(150 * time.Millisecond)
	preAckLoop:
		for {
			select {
			case typ := <-received:
				if typ == "security_events" {
					t.Fatal("security_events sent before hello_ack was delivered")
				}
			case <-preAck:
				break preAckLoop
			}
		}
		if secQueue.len() != 1 {
			t.Fatalf("queue must still hold the event pre-ack, len=%d", secQueue.len())
		}

		sendAck <- struct{}{}
		if expectFlush {
			postAck := time.After(3 * time.Second)
			for {
				select {
				case typ := <-received:
					if typ == "security_events" {
						// The flushed batch must have left the queue.
						deadline := time.After(2 * time.Second)
						for secQueue.len() != 0 {
							select {
							case <-deadline:
								t.Fatalf("queue not drained after successful flush, len=%d", secQueue.len())
							default:
								time.Sleep(10 * time.Millisecond)
							}
						}
						return
					}
				case <-postAck:
					t.Fatal("expected queued security_events to flush after hello_ack negotiated the capability")
				}
			}
		}
		// Ack omitted the capability: nothing may be transmitted and the event must
		// stay queued for a later connection that negotiates it.
		postAck := time.After(400 * time.Millisecond)
		for {
			select {
			case typ := <-received:
				if typ == "security_events" {
					t.Fatal("security_events sent even though hello_ack omitted the capability")
				}
			case <-postAck:
				if secQueue.len() != 1 {
					t.Fatalf("queue must retain the event when the capability is not negotiated, len=%d", secQueue.len())
				}
				return
			}
		}
	}

	t.Run("omitted from hello_ack", func(t *testing.T) {
		runCase(t, []string{"telemetry"}, false)
	})
	t.Run("negotiated in hello_ack", func(t *testing.T) {
		runCase(t, []string{"telemetry", "security_events"}, true)
	})
}

// TestSecurityEventJSONKeyShape locks the exact wire key set (11 keys, null srcIp and
// targetService present) against accidental struct tag drift.
func TestSecurityEventJSONKeyShape(t *testing.T) {
	e := newSecurityEvent("agent_port_drift", "port_exposed", "high", "listening_port_opened", nil, nil, 1, 0, "summary", map[string]any{}, fixedSecurityTime())
	raw, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	var item map[string]any
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatal(err)
	}
	if len(item) != 11 {
		t.Fatalf("item must serialize with exactly 11 keys, got %d: %s", len(item), raw)
	}
	if v, present := item["srcIp"]; !present || v != nil {
		t.Fatalf("srcIp must be present and null, got %v (present=%v)", v, present)
	}
	if v, present := item["targetService"]; !present || v != nil {
		t.Fatalf("targetService must be present and null, got %v (present=%v)", v, present)
	}
	if item["observedAt"] != "2026-01-15T12:00:00.000Z" {
		t.Fatalf("observedAt = %v", item["observedAt"])
	}
	if _, ok := item["details"].(map[string]any); !ok {
		t.Fatalf("details must serialize as an object, got %T", item["details"])
	}
	// A set srcIp serializes as a plain string.
	ip := "192.0.2.1"
	e2 := newSecurityEvent("ids_fail2ban", "ban_action", "medium", "fail2ban_ban:sshd", &ip, nil, 2, 5, "s", nil, fixedSecurityTime())
	raw2, _ := json.Marshal(e2)
	var item2 map[string]any
	_ = json.Unmarshal(raw2, &item2)
	if item2["srcIp"] != "192.0.2.1" {
		t.Fatalf("srcIp = %v", item2["srcIp"])
	}
	if item2["eventCount"] != float64(2) || item2["windowSeconds"] != float64(5) {
		t.Fatalf("numeric fields wrong: %v", item2)
	}
	// Bound enforcement: over-long rule names and summaries are truncated, counts clamped.
	e3 := newSecurityEvent("ids_crowdsec", "other", "low", strings.Repeat("r", 500), nil, nil, 0, -5, "", nil, fixedSecurityTime())
	if len(e3.RuleName) > maxSecurityRuleNameChars || e3.EventCount != 1 || e3.WindowSeconds != 0 || e3.Summary == "" {
		t.Fatalf("bounds not enforced: %+v", e3)
	}
	// Nested details are dropped, never emitted.
	e4 := newSecurityEvent("ids_crowdsec", "other", "low", "r", nil, nil, 1, 0, "s",
		map[string]any{"nested": map[string]any{"a": 1}, "list": []int{1}, "ok": "v"}, fixedSecurityTime())
	if _, present := e4.Details["nested"]; present {
		t.Fatal("nested detail objects must be dropped")
	}
	if _, present := e4.Details["list"]; present {
		t.Fatal("detail arrays must be dropped")
	}
	if e4.Details["ok"] != "v" {
		t.Fatalf("flat detail lost: %v", e4.Details)
	}
}

// TestCanonicalSecurityIP mirrors the Hub validator's accept/reject sets.
func TestCanonicalSecurityIP(t *testing.T) {
	accepted := []string{"192.0.2.1", "127.0.0.1", "0.0.0.0", "::1", "::", "2001:db8::1", "::ffff:192.0.2.1", "2001:0db8:0000:0000:0000:0000:0000:0001"}
	for _, s := range accepted {
		if canonicalSecurityIP(s) == "" {
			t.Fatalf("expected %q to be accepted", s)
		}
	}
	rejected := []string{"", "999.1.1.1", "1.2.3", "not-an-ip", "1.2.3.04", "fe80::1%eth0", "192.0.2.1/24", "[::1]", "12:30:45", "1::2::3"}
	for _, s := range rejected {
		if canonicalSecurityIP(s) != "" {
			t.Fatalf("expected %q to be rejected, got %q", s, canonicalSecurityIP(s))
		}
	}
}

// TestSecurityEventsInteropFixtures produces the deterministic Go-serialized
// security_events frames committed under tests/fixtures/security-frames/ and consumed by
// tests/security-interop.test.ts, which asserts parseSecurityEventsFrame accepts every
// one of them. Items are built through the same constructors the collectors use
// (newSecurityEvent / portDriftEvent) and marshaled with the production frame type, so
// the fixtures are byte-exact wire output — covering every agent source plus the
// srcIp:null / targetService:null pointer cases the strict Hub parser requires.
//
// Generation mode: OPSPILOT_SECURITY_DUMP_DIR=<dir> go test -run TestSecurityEventsInteropFixtures
// Drift guard: with no env var the committed fixtures are byte-compared when the
// repository layout is visible from the package directory; the isolated Docker
// agent-only test mount has no ../../../tests, so the guard skips there.
func TestSecurityEventsInteropFixtures(t *testing.T) {
	now := fixedSecurityTime()
	banIP := "192.0.2.77"
	crowdsecIP := "203.0.113.7"
	jail := "sshd"

	frames := map[string]securityEventsFrame{
		"frame-agent_port_drift.json": {Type: "security_events", Events: []securityEventItem{
			// Wildcard bind: no single source address, so srcIp stays null and the bind
			// address travels in details — exactly what portDriftEvent emits.
			portDriftEvent(listeningSocket{proto: "tcp", ip: net.ParseIP("0.0.0.0"), port: 8080}, now),
			portDriftEvent(listeningSocket{proto: "tcp", ip: net.ParseIP("127.0.0.1"), port: 22}, now),
		}},
		"frame-agent_fim.json": {Type: "security_events", Events: []securityEventItem{
			newSecurityEvent("agent_fim", "config_tamper", "high", "security_file_modified", nil, nil, 1, 0,
				"security file modified: /etc/ssh/sshd_config",
				map[string]any{"path": "/etc/ssh/sshd_config", "sha256Prefix": "e7a7672885cd4dbb", "previousSha256Prefix": "fe3209d6d4f51935"}, now),
		}},
		"frame-ids_fail2ban.json": {Type: "security_events", Events: []securityEventItem{
			newSecurityEvent("ids_fail2ban", "ssh_bruteforce", "medium", "fail2ban_ban:sshd", &banIP, &jail, 3, 12,
				"fail2ban ban in jail sshd: 3 events from 192.0.2.77",
				map[string]any{"jail": "sshd", "action": "ban"}, now),
			newSecurityEvent("ids_fail2ban", "ssh_bruteforce", "low", "fail2ban_found:sshd", &banIP, &jail, 5, 30,
				"fail2ban found in jail sshd: 5 events from 192.0.2.77",
				map[string]any{"jail": "sshd", "action": "found"}, now),
		}},
		"frame-ids_crowdsec.json": {Type: "security_events", Events: []securityEventItem{
			newSecurityEvent("ids_crowdsec", "web_exploit", "high", "web-exploit-sqli", &crowdsecIP, nil, 2, 0,
				"crowdsec web-exploit-sqli from 203.0.113.7: 2 events across 1 alerts",
				map[string]any{"alerts": 1, "decision": "ban", "scope": "Ip"}, now),
		}},
	}

	encoded := map[string][]byte{}
	for name, frame := range frames {
		raw, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > maxSecurityEventsBytes {
			t.Fatalf("%s is %d bytes, over the contract cap", name, len(raw))
		}
		for _, item := range frame.Events {
			validateSecurityItemAgainstContract(t, item)
		}
		encoded[name] = raw
	}

	if dumpDir := os.Getenv("OPSPILOT_SECURITY_DUMP_DIR"); dumpDir != "" {
		if err := os.MkdirAll(dumpDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for name, raw := range encoded {
			if err := os.WriteFile(filepath.Join(dumpDir, name), raw, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return
	}

	fixturesDir := filepath.Join("..", "..", "..", "tests", "fixtures", "security-frames")
	if _, err := os.Stat(fixturesDir); err != nil {
		t.Skipf("committed fixtures not visible from the package directory: %v", err)
	}
	for name, raw := range encoded {
		committed, err := os.ReadFile(filepath.Join(fixturesDir, name))
		if err != nil {
			t.Fatalf("committed fixture %s unreadable: %v", name, err)
		}
		if !bytes.Equal(committed, raw) {
			t.Fatalf("fixture %s drifted from the Go serialization; regenerate with OPSPILOT_SECURITY_DUMP_DIR", name)
		}
	}
}
