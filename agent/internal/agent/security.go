package agent

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Stage 2 security signal collectors. Every collector is strictly opt-in (OPSPILOT_SECURITY_*
// env vars, all default off), read-only, and bounded. The agent never executes blocking
// commands (iptables/nft/fail2ban-client set/cscli decisions add...): blocking belongs to
// local host firewalls and CrowdSec bouncers, never OpsPilot. Emitted frames must satisfy
// parseSecurityEventsFrame in packages/contracts/src/security.ts, so every field is bounded
// here exactly like the Hub validates it.

const (
	// Wire contract bounds (mirror packages/contracts/src/security.ts).
	maxSecurityEventsBytes     = 32 * 1024
	maxSecurityEventsPerBatch  = 50
	maxSecurityRuleNameChars   = 120
	maxSecuritySrcIPChars      = 64
	maxSecurityTargetChars     = 100
	maxSecurityEventCount      = 1_000_000
	maxSecurityWindowSeconds   = 86_400
	maxSecuritySummaryChars    = 500
	maxSecurityDetailsKeys     = 16
	maxSecurityDetailKeyChars  = 64
	maxSecurityDetailValChars  = 256
	maxSecurityItemsPerCycle   = 150
	securityFrameSafetyBytes   = 256 // headroom for the envelope seq/msgId the transport stamps
	maxSecurityFrameBytes      = maxSecurityEventsBytes - securityFrameSafetyBytes
	maxSecurityCrowdSecBody    = 512 * 1024
	maxSecurityCrowdSecAlerts  = 512
	maxSecurityCrowdSecPerPoll = 64
	maxSecurityFail2BanRead    = 256 * 1024
	maxSecurityFail2BanLine    = 4096
	maxSecurityFail2BanPerPoll = 64
	maxSecurityPortDriftLines  = 4096
	maxSecurityPortDriftRead   = 512 * 1024
	maxSecurityPortDriftEvents = 64
	maxSecurityFIMPaths        = 20
)

// securityEventItem mirrors AgentSecurityEventItem in packages/contracts/src/security.ts.
// SrcIp and TargetService are pointers WITHOUT omitempty so the keys are always present
// (null when absent), exactly like the strict Hub parser requires.
type securityEventItem struct {
	Source        string         `json:"source"`
	Category      string         `json:"category"`
	Severity      string         `json:"severity"`
	RuleName      string         `json:"ruleName"`
	SrcIP         *string        `json:"srcIp"`
	TargetService *string        `json:"targetService"`
	EventCount    int            `json:"eventCount"`
	WindowSeconds int            `json:"windowSeconds"`
	Summary       string         `json:"summary"`
	Details       map[string]any `json:"details"`
	ObservedAt    string         `json:"observedAt"`
}

type securityEventsFrame struct {
	Type   string              `json:"type"`
	Events []securityEventItem `json:"events"`
}

// stripControlRune removes control characters (including ANSI escapes and NUL) so
// untrusted strings can never smuggle terminal control sequences into Hub storage.
func stripControlRune(r rune) rune {
	if unicode.IsControl(r) {
		return -1
	}
	return r
}

// boundSecurityString strips control characters, trims, and caps the string at maxUnits
// UTF-16 code units on a rune boundary — JS string.length (what the Hub parser measures)
// counts UTF-16 units, so bounding by units guarantees the Hub accepts the value.
func boundSecurityString(s string, maxUnits int) string {
	if maxUnits <= 0 {
		return ""
	}
	s = strings.Map(stripControlRune, s)
	s = strings.TrimSpace(s)
	units := 0
	for i, r := range s {
		u := utf16UnitsForRune(r)
		if units+u > maxUnits {
			return s[:i]
		}
		units += u
	}
	return s
}

// canonicalSecurityIP returns the canonical form of a plain IPv4/IPv6 address, or ""
// when the string is not a valid address (zones, CIDR and brackets are rejected by
// net.ParseIP, matching the Hub's validator).
func canonicalSecurityIP(s string) string {
	if s == "" || len(s) > maxSecuritySrcIPChars {
		return ""
	}
	ip := net.ParseIP(strings.TrimSpace(s))
	if ip == nil {
		return ""
	}
	return ip.String()
}

// sanitizeSecurityDetails keeps only flat primitive values with bounded keys/strings,
// mirroring the Hub's details validator (nested objects and arrays are never emitted).
func sanitizeSecurityDetails(in map[string]any) map[string]any {
	out := map[string]any{}
	if in == nil {
		return out
	}
	keys := make([]string, 0, len(in))
	for k := range in {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if len(out) >= maxSecurityDetailsKeys {
			break
		}
		key := boundSecurityString(k, maxSecurityDetailKeyChars)
		if key == "" {
			continue
		}
		switch v := in[k].(type) {
		case string:
			out[key] = boundSecurityString(v, maxSecurityDetailValChars)
		case bool:
			out[key] = v
		case nil:
			out[key] = nil
		case int:
			out[key] = v
		case int64:
			out[key] = v
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) {
				out[key] = v
			}
		default:
			// nested maps, slices and every other type are dropped, never emitted
		}
	}
	return out
}

// newSecurityEvent builds one wire item with every contract bound enforced. observedAt is
// always the collection time (never an attacker/log-supplied timestamp): the Hub rejects
// timestamps older than its buffered-window bound, so historical times belong in details.
func newSecurityEvent(source, category, severity, ruleName string, srcIP *string, targetService *string, eventCount, windowSeconds int, summary string, details map[string]any, observedAt time.Time) securityEventItem {
	if eventCount < 1 {
		eventCount = 1
	}
	if eventCount > maxSecurityEventCount {
		eventCount = maxSecurityEventCount
	}
	if windowSeconds < 0 {
		windowSeconds = 0
	}
	if windowSeconds > maxSecurityWindowSeconds {
		windowSeconds = maxSecurityWindowSeconds
	}
	rule := boundSecurityString(ruleName, maxSecurityRuleNameChars)
	if rule == "" {
		rule = "security_event"
	}
	sum := boundSecurityString(summary, maxSecuritySummaryChars)
	if sum == "" {
		sum = "security event"
	}
	var src *string
	if srcIP != nil {
		if canonical := canonicalSecurityIP(*srcIP); canonical != "" {
			src = &canonical
		}
	}
	var target *string
	if targetService != nil {
		if t := boundSecurityString(*targetService, maxSecurityTargetChars); t != "" {
			target = &t
		}
	}
	return securityEventItem{
		Source:        source,
		Category:      category,
		Severity:      severity,
		RuleName:      rule,
		SrcIP:         src,
		TargetService: target,
		EventCount:    eventCount,
		WindowSeconds: windowSeconds,
		Summary:       sum,
		Details:       sanitizeSecurityDetails(details),
		ObservedAt:    observedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
	}
}

// securityFrameSize returns the encoded size of one frame payload.
func securityFrameSize(items []securityEventItem) int {
	raw, err := json.Marshal(securityEventsFrame{Type: "security_events", Events: items})
	if err != nil {
		return maxSecurityFrameBytes + 1
	}
	return len(raw)
}

// batchSecurityFrames splits items into frames of at most maxSecurityEventsPerBatch items
// and maxSecurityFrameBytes encoded bytes (leaving headroom for the envelope fields), so
// every emitted frame passes the Hub's size and batch caps.
func batchSecurityFrames(items []securityEventItem) [][]securityEventItem {
	var batches [][]securityEventItem
	var current []securityEventItem
	flush := func() {
		if len(current) > 0 {
			batches = append(batches, current)
			current = nil
		}
	}
	for _, item := range items {
		if len(current) == 0 && securityFrameSize([]securityEventItem{item}) > maxSecurityFrameBytes {
			log.Printf("dropping oversized security event %q", item.RuleName)
			continue
		}
		candidate := append(append([]securityEventItem{}, current...), item)
		if len(candidate) > maxSecurityEventsPerBatch || securityFrameSize(candidate) > maxSecurityFrameBytes {
			flush()
			current = []securityEventItem{item}
			continue
		}
		current = candidate
	}
	flush()
	return batches
}

// securityCollectorsEnabled reports whether any security collector is configured.
func securityCollectorsEnabled(cfg config) bool {
	return cfg.SecurityPortDrift || cfg.SecurityFail2BanLog != "" ||
		(cfg.SecurityCrowdSecURL != "" && cfg.SecurityCrowdSecAPIKey != "") ||
		len(cfg.SecurityFIMPaths) > 0
}

// securityCollector runs every enabled collector and concatenates their events.
type securityCollector struct {
	portDrift *portDriftCollector
	fim       *fimCollector
	fail2ban  *fail2banCollector
	crowdsec  *crowdsecCollector
}

func newSecurityCollector(cfg config, store *securityStateStore) *securityCollector {
	if !securityCollectorsEnabled(cfg) {
		return nil
	}
	c := &securityCollector{}
	if cfg.SecurityPortDrift {
		c.portDrift = newPortDriftCollector(cfg.ProcRoot)
		c.portDrift.store = store
	}
	if len(cfg.SecurityFIMPaths) > 0 {
		c.fim = newFIMCollector(cfg.SecurityFIMPaths)
		c.fim.store = store
	}
	if cfg.SecurityFail2BanLog != "" {
		c.fail2ban = newFail2BanCollector(cfg.SecurityFail2BanLog, cfg.SecurityInterval)
	}
	if cfg.SecurityCrowdSecURL != "" && cfg.SecurityCrowdSecAPIKey != "" {
		c.crowdsec = newCrowdSecCollector(cfg.SecurityCrowdSecURL, cfg.SecurityCrowdSecAPIKey, cfg.SecurityInterval)
	}
	if c.portDrift == nil && c.fim == nil && c.fail2ban == nil && c.crowdsec == nil {
		return nil
	}
	return c
}

func (c *securityCollector) collect() []securityEventItem {
	var out []securityEventItem
	if c.portDrift != nil {
		out = append(out, c.portDrift.collect()...)
	}
	if c.fim != nil {
		out = append(out, c.fim.collect()...)
	}
	if c.fail2ban != nil {
		out = append(out, c.fail2ban.collect()...)
	}
	if c.crowdsec != nil {
		out = append(out, c.crowdsec.collect()...)
	}
	return out
}

// ---------------------------------------------------------------------------
// Listening port drift (/proc/net/tcp + /proc/net/tcp6)
// ---------------------------------------------------------------------------

type listeningSocket struct {
	proto string
	ip    net.IP
	port  int
}

type portDriftCollector struct {
	tcpPath  string
	tcp6Path string
	now      func() time.Time
	// store persists the baseline across restarts (nil keeps it in memory only).
	store *securityStateStore

	mu           sync.Mutex
	baseline     map[string]listeningSocket
	haveBaseline bool
}

func newPortDriftCollector(procRoot string) *portDriftCollector {
	return &portDriftCollector{
		tcpPath:  filepath.Join(procRoot, "net", "tcp"),
		tcp6Path: filepath.Join(procRoot, "net", "tcp6"),
		now:      time.Now,
		baseline: map[string]listeningSocket{},
	}
}

// decodeProcIPv4 decodes the little-endian hex word /proc uses for IPv4 addresses.
func decodeProcIPv4(hexStr string) net.IP {
	if len(hexStr) != 8 {
		return nil
	}
	word, err := strconv.ParseUint(hexStr, 16, 32)
	if err != nil {
		return nil
	}
	return net.IPv4(byte(word), byte(word>>8), byte(word>>16), byte(word>>24))
}

// decodeProcIPv6 decodes the four little-endian 32-bit words /proc uses for IPv6.
func decodeProcIPv6(hexStr string) net.IP {
	if len(hexStr) != 32 {
		return nil
	}
	raw := make([]byte, 16)
	for i := 0; i < 4; i++ {
		word, err := strconv.ParseUint(hexStr[i*8:i*8+8], 16, 32)
		if err != nil {
			return nil
		}
		raw[i*4] = byte(word)
		raw[i*4+1] = byte(word >> 8)
		raw[i*4+2] = byte(word >> 16)
		raw[i*4+3] = byte(word >> 24)
	}
	return net.IP(raw)
}

// parseProcNetTCP parses LISTEN (st == "0A") sockets from one /proc/net/tcp(6) snapshot.
func parseProcNetTCP(data []byte, proto string) []listeningSocket {
	var out []listeningSocket
	lines := strings.Split(string(data), "\n")
	for i, line := range lines {
		if i == 0 {
			continue // header row
		}
		if i > maxSecurityPortDriftLines {
			break
		}
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[3] != "0A" {
			continue
		}
		local := fields[1]
		idx := strings.LastIndex(local, ":")
		if idx < 0 {
			continue
		}
		var ip net.IP
		if proto == "tcp" {
			ip = decodeProcIPv4(local[:idx])
		} else {
			ip = decodeProcIPv6(local[:idx])
		}
		if ip == nil {
			continue
		}
		port, err := strconv.ParseUint(local[idx+1:], 16, 32)
		if err != nil || port == 0 || port > 65535 {
			continue
		}
		out = append(out, listeningSocket{proto: proto, ip: ip, port: int(port)})
	}
	return out
}

func socketKey(s listeningSocket) string {
	return s.proto + "|" + s.ip.String() + "|" + strconv.Itoa(s.port)
}

// collect returns events for listening sockets that were not in the previous baseline.
// The first successful scan only establishes the baseline (zero startup alerts) unless a
// persisted baseline was loaded, in which case the first scan already diffs against it
// and reports ports that opened while the agent was down. The baseline is replaced by
// each scan's current set, so a closed-then-reopened port fires again while a
// persistently open port never repeats; every established or changed baseline is
// persisted best-effort so a restart keeps the detection continuity.
func (c *portDriftCollector) collect() []securityEventItem {
	c.mu.Lock()
	defer c.mu.Unlock()
	current := map[string]listeningSocket{}
	readOK := false
	for _, spec := range []struct {
		path  string
		proto string
	}{
		{c.tcpPath, "tcp"},
		{c.tcp6Path, "tcp6"},
	} {
		data, _, err := readCapped(spec.path, maxSecurityPortDriftRead)
		if err != nil {
			continue
		}
		readOK = true
		for _, s := range parseProcNetTCP(data, spec.proto) {
			current[socketKey(s)] = s
		}
	}
	if !readOK {
		return nil
	}
	now := c.now().UTC()
	if !c.haveBaseline && c.store != nil {
		if keys, ok := c.store.portDriftBaseline(); ok {
			// Only key membership is ever diffed, so keys alone rebuild the baseline.
			for _, k := range keys {
				c.baseline[k] = listeningSocket{}
			}
			c.haveBaseline = true
			log.Printf("port drift: loaded %d persisted baseline sockets", len(keys))
		}
	}
	if !c.haveBaseline {
		// First run ever: silent baseline, persisted so the next restart diffs against it.
		c.baseline = current
		c.haveBaseline = true
		c.persistLocked()
		return nil
	}
	var events []securityEventItem
	keys := make([]string, 0, len(current))
	for k := range current {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if _, seen := c.baseline[k]; seen {
			continue
		}
		events = append(events, portDriftEvent(current[k], now))
		if len(events) >= maxSecurityPortDriftEvents {
			break
		}
	}
	changed := !sameSocketKeys(c.baseline, current)
	c.baseline = current
	if changed {
		c.persistLocked()
	}
	return events
}

// sameSocketKeys reports whether two socket sets contain exactly the same keys.
func sameSocketKeys(a, b map[string]listeningSocket) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			return false
		}
	}
	return true
}

// persistLocked saves the current baseline keys best-effort; a persistence failure
// never interrupts collection (the in-memory baseline keeps working).
func (c *portDriftCollector) persistLocked() {
	if c.store == nil {
		return
	}
	keys := make([]string, 0, len(c.baseline))
	for k := range c.baseline {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if err := c.store.savePortDrift(keys); err != nil {
		log.Printf("port drift baseline persist failed: %v", err)
	}
}

func portDriftEvent(s listeningSocket, now time.Time) securityEventItem {
	bind := s.ip.String()
	details := map[string]any{"proto": s.proto, "port": s.port}
	var srcIP *string
	if s.ip.IsUnspecified() {
		// A wildcard bind has no single source address; record it in details instead.
		details["bind"] = bind
	} else {
		srcIP = &bind
	}
	severity := "high"
	if s.ip.IsLoopback() {
		severity = "low"
	}
	summary := fmt.Sprintf("new listening %s port %d on %s", s.proto, s.port, bind)
	return newSecurityEvent("agent_port_drift", "port_exposed", severity, "listening_port_opened", srcIP, nil, 1, 0, summary, details, now)
}

// ---------------------------------------------------------------------------
// Security file integrity (SHA-256 baseline, never file contents)
// ---------------------------------------------------------------------------

type fimCollector struct {
	paths []string
	now   func() time.Time
	// store persists the baseline across restarts (nil keeps it in memory only).
	store *securityStateStore

	mu          sync.Mutex
	baseline    map[string]string
	initialized bool
}

func newFIMCollector(paths []string) *fimCollector {
	cp := append([]string{}, paths...)
	if len(cp) > maxSecurityFIMPaths {
		cp = cp[:maxSecurityFIMPaths]
	}
	return &fimCollector{paths: cp, now: time.Now, baseline: map[string]string{}}
}

// fimFileHash returns the SHA-256 of a regular file up to 1 MiB plus a status. Symlinks,
// directories, devices, oversized and unreadable files are never read.
func fimFileHash(path string) (hash, status string) {
	fi, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", "missing"
		}
		return "", "unreadable"
	}
	if !fi.Mode().IsRegular() {
		return "", "invalid"
	}
	if fi.Size() > maxHashBytes {
		return "", "too_large"
	}
	f, err := os.Open(path)
	if err != nil {
		return "", "unreadable"
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, maxHashBytes+1)); err != nil {
		return "", "unreadable"
	}
	return hex.EncodeToString(h.Sum(nil)), "ok"
}

func fimDisplayPath(path string) string {
	return boundSecurityString(path, maxSecurityDetailValChars)
}

// collect baselines on the first scan (no startup alerts) and afterwards emits high
// severity events when a tracked file's hash changes or the file disappears. When a
// persisted baseline exists, the first scan after a restart already diffs against it,
// so files modified or removed while the agent was down are reported immediately. File
// contents are never read into an event — only hash prefixes and the path — and every
// established or changed baseline is persisted best-effort (hashes only, never
// contents).
func (c *fimCollector) collect() []securityEventItem {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now().UTC()
	if !c.initialized && c.store != nil {
		if persisted, ok := c.store.fimBaseline(); ok {
			// Keep only currently configured paths: entries for paths the operator
			// removed from the allowlist must not linger in the persisted state.
			for _, p := range c.paths {
				if h, tracked := persisted[p]; tracked {
					c.baseline[p] = h
				}
			}
			c.initialized = true
			log.Printf("fim: loaded %d persisted baseline hashes", len(c.baseline))
		}
	}
	if !c.initialized {
		for _, p := range c.paths {
			if hash, status := fimFileHash(p); status == "ok" {
				c.baseline[p] = hash
			}
		}
		c.initialized = true
		c.persistLocked()
		return nil
	}
	var events []securityEventItem
	dirty := false
	for _, p := range c.paths {
		hash, status := fimFileHash(p)
		prev, tracked := c.baseline[p]
		if status == "ok" {
			if !tracked {
				// A previously absent file appeared: baseline it silently.
				c.baseline[p] = hash
				dirty = true
				continue
			}
			if hash != prev {
				events = append(events, newSecurityEvent("agent_fim", "config_tamper", "high", "security_file_modified", nil, nil, 1, 0,
					fmt.Sprintf("security file modified: %s", fimDisplayPath(p)),
					map[string]any{"path": fimDisplayPath(p), "sha256Prefix": hash[:16], "previousSha256Prefix": prev[:16]}, now))
				c.baseline[p] = hash
				dirty = true
			}
			continue
		}
		if tracked {
			events = append(events, newSecurityEvent("agent_fim", "config_tamper", "high", "security_file_removed", nil, nil, 1, 0,
				fmt.Sprintf("security file removed or unreadable: %s", fimDisplayPath(p)),
				map[string]any{"path": fimDisplayPath(p), "state": status, "previousSha256Prefix": prev[:16]}, now))
			delete(c.baseline, p)
			dirty = true
		}
	}
	if dirty {
		c.persistLocked()
	}
	return events
}

// persistLocked saves the current baseline hashes best-effort; a persistence failure
// never interrupts collection (the in-memory baseline keeps working).
func (c *fimCollector) persistLocked() {
	if c.store == nil {
		return
	}
	hashes := make(map[string]string, len(c.baseline))
	for p, h := range c.baseline {
		hashes[p] = h
	}
	if err := c.store.saveFIM(hashes); err != nil {
		log.Printf("fim baseline persist failed: %v", err)
	}
}

// ---------------------------------------------------------------------------
// Fail2Ban log adapter (read-only tail, aggregation, rotation handling)
// ---------------------------------------------------------------------------

var (
	fail2banLineRE = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:,\d{1,3})?)\s+\S+\s+\[\d+\]:\s+(NOTICE|INFO)\s+\[([^\]]{1,64})\]\s+(Ban|Found)\s+(\S{1,64})\s*$`)
	fail2banJailRE = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
)

type fail2banAggregate struct {
	action       string
	jail         string
	ipToken      string
	srcIP        *string
	count        int
	firstAt      time.Time
	lastAt       time.Time
	hasTimestamp bool
}

type fail2banCollector struct {
	path     string
	interval time.Duration
	now      func() time.Time

	mu       sync.Mutex
	offset   int64
	fileInfo os.FileInfo
	started  bool
}

func newFail2BanCollector(path string, interval time.Duration) *fail2banCollector {
	return &fail2banCollector{path: path, interval: interval, now: time.Now}
}

// parseFail2BanTime parses the leading Fail2Ban timestamp ("2006-01-02 15:04:05,000").
func parseFail2BanTime(raw string) (time.Time, bool) {
	for _, layout := range []string{"2006-01-02 15:04:05,000", "2006-01-02 15:04:05"} {
		if t, err := time.ParseInLocation(layout, raw, time.Local); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// fail2banCategory maps a jail+action to the wire category per the Stage 2 contract.
func fail2banCategory(action, jail string) string {
	lower := strings.ToLower(jail)
	if action == "Ban" {
		if strings.Contains(lower, "ssh") {
			return "ssh_bruteforce"
		}
		return "ban_action"
	}
	// Found
	switch {
	case strings.Contains(lower, "ssh"):
		return "ssh_bruteforce"
	case strings.Contains(lower, "nginx"), strings.Contains(lower, "http"),
		strings.Contains(lower, "apache"), strings.Contains(lower, "caddy"):
		return "web_scan"
	default:
		return "other"
	}
}

// collect tails new log lines only: the first poll seeks to EOF (no historical replay),
// rotation/truncation (inode change or size shrink) resets the offset, and each poll reads
// at most maxSecurityFail2BanRead bytes of complete lines. Matching lines are aggregated
// per (action, jail, ip) so a burst emits one event with the full eventCount.
func (c *fail2banCollector) collect() []securityEventItem {
	c.mu.Lock()
	defer c.mu.Unlock()
	fi, err := os.Lstat(c.path)
	if err != nil || !fi.Mode().IsRegular() {
		// Missing or not a regular file (symlink/fifo/dir): skip this cycle, keep state.
		return nil
	}
	now := c.now().UTC()
	if !c.started {
		c.started = true
		c.fileInfo = fi
		c.offset = fi.Size()
		return nil
	}
	if !os.SameFile(c.fileInfo, fi) || fi.Size() < c.offset {
		c.offset = 0 // rotated or truncated
	}
	c.fileInfo = fi
	f, err := os.Open(c.path)
	if err != nil {
		return nil
	}
	defer f.Close()
	if _, err := f.Seek(c.offset, io.SeekStart); err != nil {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSecurityFail2BanRead+1))
	if err != nil {
		return nil
	}
	if len(data) > maxSecurityFail2BanRead {
		data = data[:maxSecurityFail2BanRead]
	}
	lastNL := bytes.LastIndexByte(data, '\n')
	if lastNL < 0 {
		return nil // only a partial line so far; retry from the same offset next cycle
	}
	complete := data[:lastNL+1]
	c.offset += int64(lastNL + 1)

	aggregates := map[string]*fail2banAggregate{}
	for _, line := range strings.Split(string(complete), "\n") {
		if len(line) > maxSecurityFail2BanLine {
			continue
		}
		m := fail2banLineRE.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		jail := m[3]
		if !fail2banJailRE.MatchString(jail) {
			continue
		}
		action := m[4]
		ipToken := m[5]
		var srcIP *string
		if canonical := canonicalSecurityIP(ipToken); canonical != "" {
			srcIP = &canonical
		}
		key := action + "|" + jail + "|" + ipToken
		agg := aggregates[key]
		if agg == nil {
			agg = &fail2banAggregate{action: action, jail: jail, ipToken: ipToken, srcIP: srcIP, firstAt: now, lastAt: now}
			aggregates[key] = agg
		}
		agg.count++
		if t, ok := parseFail2BanTime(m[1]); ok {
			if !agg.hasTimestamp || t.Before(agg.firstAt) {
				agg.firstAt = t
			}
			if !agg.hasTimestamp || t.After(agg.lastAt) {
				agg.lastAt = t
			}
			agg.hasTimestamp = true
		}
	}

	keys := make([]string, 0, len(aggregates))
	for k := range aggregates {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var events []securityEventItem
	for _, k := range keys {
		if len(events) >= maxSecurityFail2BanPerPoll {
			log.Printf("fail2ban poll produced more than %d aggregates; dropping the rest this cycle", maxSecurityFail2BanPerPoll)
			break
		}
		agg := aggregates[k]
		category := fail2banCategory(agg.action, agg.jail)
		severity := "low"
		if agg.action == "Ban" {
			severity = "medium"
		}
		windowSeconds := int(c.interval.Seconds())
		if agg.hasTimestamp {
			windowSeconds = int(agg.lastAt.Sub(agg.firstAt).Seconds())
		}
		ipDisplay := "an unparseable address"
		if agg.srcIP != nil {
			ipDisplay = *agg.srcIP
		}
		ruleName := "fail2ban_" + strings.ToLower(agg.action) + ":" + agg.jail
		summary := fmt.Sprintf("fail2ban %s in jail %s: %d events from %s", strings.ToLower(agg.action), agg.jail, agg.count, ipDisplay)
		jail := agg.jail
		events = append(events, newSecurityEvent("ids_fail2ban", category, severity, ruleName, agg.srcIP, &jail, agg.count, windowSeconds, summary,
			map[string]any{"jail": agg.jail, "action": strings.ToLower(agg.action)}, now))
	}
	return events
}

// ---------------------------------------------------------------------------
// CrowdSec LAPI adapter (loopback-only, no redirects, cursor dedup)
// ---------------------------------------------------------------------------

// validLoopbackCrowdSecURL accepts only http(s) loopback base URLs without credentials,
// query or fragment, so the agent can never leak its LAPI key off-host or become an SSRF
// proxy.
func validLoopbackCrowdSecURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return false
	}
	if u.Path != "" && u.Path != "/" {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// parseSecurityFIMPaths splits the comma-separated FIM allowlist, keeping only absolute
// paths (max maxSecurityFIMPaths).
func parseSecurityFIMPaths(raw string) []string {
	var out []string
	for _, p := range splitCSV(raw) {
		if !filepath.IsAbs(p) {
			log.Printf("ignoring non-absolute OPSPILOT_SECURITY_FIM_PATHS entry %q", p)
			continue
		}
		out = append(out, p)
		if len(out) >= maxSecurityFIMPaths {
			break
		}
	}
	return out
}

type crowdsecAlert struct {
	id           int64
	scenario     string
	eventsCount  int
	sourceIP     string
	sourceScope  string
	decisionTypes []string
}

type crowdsecCollector struct {
	baseURL  string
	apiKey   string
	interval time.Duration
	client   *http.Client
	now      func() time.Time

	mu       sync.Mutex
	maxID    int64
	lastPoll time.Time
}

func newCrowdSecCollector(baseURL, apiKey string, interval time.Duration) *crowdsecCollector {
	if !validLoopbackCrowdSecURL(baseURL) {
		log.Printf("crowdsec collector disabled: OPSPILOT_SECURITY_CROWDSEC_URL must be a loopback http(s) URL")
		return nil
	}
	return &crowdsecCollector{
		baseURL:  strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		apiKey:   apiKey,
		interval: interval,
		now:      time.Now,
		client: &http.Client{
			Timeout: 5 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return errors.New("crowdsec redirects are not allowed")
			},
		},
	}
}

func coerceJSONString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func coerceJSONInt(v any) int64 {
	switch t := v.(type) {
	case json.Number:
		n, err := t.Int64()
		if err == nil {
			return n
		}
		if f, ferr := t.Float64(); ferr == nil {
			return int64(f)
		}
	case float64:
		return int64(t)
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(t), 10, 64)
		if err == nil {
			return n
		}
	}
	return 0
}

// parseCrowdSecAlerts decodes the LAPI alerts response (a bare array, or an object with a
// data array), capping the alert count and skipping entries without a positive numeric id.
func parseCrowdSecAlerts(body []byte) ([]crowdsecAlert, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var raw any
	if err := dec.Decode(&raw); err != nil {
		return nil, err
	}
	var arr []any
	switch v := raw.(type) {
	case []any:
		arr = v
	case map[string]any:
		data, ok := v["data"].([]any)
		if !ok {
			return nil, errors.New("unexpected crowdsec response shape")
		}
		arr = data
	default:
		return nil, errors.New("unexpected crowdsec response shape")
	}
	if len(arr) > maxSecurityCrowdSecAlerts {
		arr = arr[:maxSecurityCrowdSecAlerts]
	}
	out := make([]crowdsecAlert, 0, len(arr))
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		a := crowdsecAlert{
			id:          coerceJSONInt(m["id"]),
			scenario:    coerceJSONString(m["scenario"]),
			eventsCount: int(coerceJSONInt(m["events_count"])),
		}
		if src, ok := m["source"].(map[string]any); ok {
			a.sourceIP = coerceJSONString(src["ip"])
			a.sourceScope = coerceJSONString(src["scope"])
		}
		if decisions, ok := m["decisions"].([]any); ok {
			for _, d := range decisions {
				if dm, ok := d.(map[string]any); ok {
					if t := coerceJSONString(dm["type"]); t != "" {
						a.decisionTypes = append(a.decisionTypes, t)
					}
				}
			}
		}
		if a.id <= 0 {
			continue
		}
		out = append(out, a)
	}
	return out, nil
}

func containsAnyLower(lower string, needles ...string) bool {
	for _, n := range needles {
		if strings.Contains(lower, n) {
			return true
		}
	}
	return false
}

// crowdsecCategory maps a scenario to the wire category per the Stage 2 contract.
func crowdsecCategory(scenario string, hasBan bool) string {
	lower := strings.ToLower(scenario)
	switch {
	case strings.Contains(lower, "ssh"):
		return "ssh_bruteforce"
	case containsAnyLower(lower, "sqli", "xss", "cve", "exploit", "backdoor", "traversal", "lfi", "rce"):
		return "web_exploit"
	case containsAnyLower(lower, "http-probing", "http-crawl", "http-bad-user-agent", "scan", "404"):
		return "web_scan"
	case hasBan:
		return "ban_action"
	default:
		return "other"
	}
}

func crowdsecSeverity(category string, hasBan bool) string {
	if category == "web_exploit" {
		return "high"
	}
	if hasBan || category == "ssh_bruteforce" {
		return "medium"
	}
	return "low"
}

// collect polls the loopback LAPI once, deduplicates by alert id cursor (advanced only
// past emitted alerts, so nothing is lost on capped polls) and aggregates by
// (scenario, srcIp). Failures never advance the cursor and never log the API key.
func (c *crowdsecCollector) collect() []securityEventItem {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now().UTC()
	since := c.lastPoll
	if since.IsZero() {
		since = now.Add(-c.interval)
	}
	window := now.Sub(since)
	if window < c.interval {
		window = c.interval
	}
	secs := int64(math.Ceil(window.Seconds()))
	if secs < 1 {
		secs = 1
	}
	// Add 1s overlap beyond the measured window so alerts on the boundary are not
	// dropped by sub-second truncation in LAPI; c.maxID deduplicates any overlap.
	secs++
	endpoint := c.baseURL + "/v1/alerts?since=" + url.QueryEscape(fmt.Sprintf("%ds", secs))
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("X-Api-Key", c.apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		log.Printf("crowdsec poll failed: %v", err)
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		log.Printf("crowdsec poll returned HTTP %d; will retry next cycle", resp.StatusCode)
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxSecurityCrowdSecBody+1))
	if err != nil || len(body) > maxSecurityCrowdSecBody {
		log.Printf("crowdsec response unreadable or oversized")
		return nil
	}
	alerts, err := parseCrowdSecAlerts(body)
	if err != nil {
		log.Printf("crowdsec response invalid: %v", err)
		return nil
	}

	var fresh []crowdsecAlert
	for _, a := range alerts {
		if a.id > c.maxID {
			fresh = append(fresh, a)
		}
	}
	sort.Slice(fresh, func(i, j int) bool { return fresh[i].id < fresh[j].id })
	truncated := len(fresh) > maxSecurityCrowdSecPerPoll
	if truncated {
		fresh = fresh[:maxSecurityCrowdSecPerPoll]
	}

	type groupKey struct {
		scenario string
		srcIP    string
	}
	groups := map[groupKey][]crowdsecAlert{}
	for _, a := range fresh {
		srcIP := ""
		if canonical := canonicalSecurityIP(a.sourceIP); canonical != "" {
			srcIP = canonical
		}
		groups[groupKey{scenario: a.scenario, srcIP: srcIP}] = append(groups[groupKey{scenario: a.scenario, srcIP: srcIP}], a)
	}
	keys := make([]groupKey, 0, len(groups))
	for k := range groups {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].scenario != keys[j].scenario {
			return keys[i].scenario < keys[j].scenario
		}
		return keys[i].srcIP < keys[j].srcIP
	})

	var events []securityEventItem
	var maxEmitted int64
	for _, k := range keys {
		group := groups[k]
		hasBan := false
		totalEvents := 0
		for _, a := range group {
			for _, dt := range a.decisionTypes {
				if strings.Contains(strings.ToLower(dt), "ban") {
					hasBan = true
				}
			}
			if a.eventsCount > 0 {
				totalEvents += a.eventsCount
			} else {
				totalEvents++
			}
			if a.id > maxEmitted {
				maxEmitted = a.id
			}
		}
		first := group[0]
		scenario := boundSecurityString(redact(first.scenario), maxSecurityRuleNameChars)
		if scenario == "" {
			scenario = "crowdsec_alert"
		}
		category := crowdsecCategory(first.scenario, hasBan)
		severity := crowdsecSeverity(category, hasBan)
		var srcIP *string
		if k.srcIP != "" {
			ip := k.srcIP
			srcIP = &ip
		}
		ipDisplay := "an unknown address"
		if srcIP != nil {
			ipDisplay = *srcIP
		}
		summary := fmt.Sprintf("crowdsec %s from %s: %d events across %d alerts", boundSecurityString(redact(first.scenario), 200), ipDisplay, totalEvents, len(group))
		details := map[string]any{"alerts": len(group)}
		if scope := boundSecurityString(redact(first.sourceScope), maxSecurityDetailValChars); scope != "" {
			details["scope"] = scope
		}
		if len(first.decisionTypes) > 0 {
			if decision := boundSecurityString(redact(first.decisionTypes[0]), maxSecurityDetailValChars); decision != "" {
				details["decision"] = decision
			}
		}
		events = append(events, newSecurityEvent("ids_crowdsec", category, severity, scenario, srcIP, nil, totalEvents, 0, summary, details, now))
	}
	if maxEmitted > c.maxID {
		c.maxID = maxEmitted
	}
	if !truncated {
		c.lastPoll = now
	} else if c.lastPoll.IsZero() {
		// Anchor the first poll's window start so subsequent drain polls keep reaching
		// back to alerts created before `now` until the >64 backlog finishes draining.
		c.lastPoll = since
	}
	return events
}
