package agent

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

type identity struct {
	AgentID     string `json:"agentId"`
	AgentSecret string `json:"agentSecret"`
}
type diagnosticRequest struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	Tool      string `json:"tool"`
	Service   string `json:"service"`
}
type diagnosticResult struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	Tool      string `json:"tool"`
	Ok        bool   `json:"ok"`
	Content   string `json:"content"`
}
type telemetry struct {
	Type           string            `json:"type"`
	Timestamp      string            `json:"timestamp"`
	SampledAt      string            `json:"sampledAt,omitempty"`
	CPUPercent     float64           `json:"cpuPercent"`
	MemoryPercent  float64           `json:"memoryPercent"`
	DiskPercent    float64           `json:"diskPercent"`
	NetworkRxBytes uint64            `json:"networkRxBytes"`
	NetworkTxBytes uint64            `json:"networkTxBytes"`
	UptimeSeconds  uint64            `json:"uptimeSeconds"`
	ConfigHashes   map[string]string `json:"configHashes"`
}

// protocolVersion is the agent wire protocol version reported on enrollment and hello.
// v3 adds the envelope-level replay fields (seq/msgId) the Hub strips before validation.
const protocolVersion = 3

// agentVersion identifies the running binary; overridable at build time via -ldflags.
var agentVersion = "0.1.0"

// advertisedCapabilities lists what this agent can do by default; the Hub negotiates the
// intersection. `host_signals` is always advertised and stays silent until hello_ack
// includes it. `workloads` and `config_diffs` are not in this base list: capabilitiesFor
// appends them only when the operator opted in locally.
var advertisedCapabilities = []string{"telemetry", "systemd_status", "diagnostics", "host_signals"}

// capabilitiesFor returns the capabilities this agent advertises for the given config:
// the base set, then "workloads" when either workload collector is enabled, then
// "config_diffs" when controlled config diffs are enabled, then "security_events" when at
// least one opt-in security collector is configured.
func capabilitiesFor(cfg config) []string {
	caps := make([]string, 0, len(advertisedCapabilities)+3)
	caps = append(caps, advertisedCapabilities...)
	if cfg.WorkloadDocker || cfg.WorkloadSystemd {
		caps = append(caps, "workloads")
	}
	if cfg.ConfigDiffs {
		caps = append(caps, "config_diffs")
	}
	if securityCollectorsEnabled(cfg) {
		caps = append(caps, "security_events")
	}
	return caps
}

type helloMessage struct {
	Type            string   `json:"type"`
	ProtocolVersion int      `json:"protocolVersion"`
	AgentVersion    string   `json:"agentVersion"`
	Capabilities    []string `json:"capabilities"`
}

type helloAck struct {
	Type            string   `json:"type"`
	ProtocolVersion int      `json:"protocolVersion"`
	Capabilities    []string `json:"capabilities"`
}

// capabilitiesRequiringAck lists opt-in capabilities that must be explicitly confirmed in
// hello_ack before the agent emits their frames. A missing ack leaves these off and keeps
// the base advertised set; older Hubs that omit the name never receive the frames.
var capabilitiesRequiringAck = map[string]bool{
	"workloads":       true,
	"config_diffs":    true,
	"host_signals":    true,
	"security_events": true,
}

// capabilitySet tracks the negotiated capabilities; before any ack it defaults to all
// advertised base capabilities while holding back opt-in ack-gated ones like workloads
// and config_diffs.
type capabilitySet struct {
	mu         sync.Mutex
	advertised []string
	set        map[string]bool
}

func newCapabilitySet(capabilities ...string) *capabilitySet {
	if len(capabilities) == 0 {
		capabilities = advertisedCapabilities
	}
	set := map[string]bool{}
	for _, c := range capabilities {
		if !capabilitiesRequiringAck[c] {
			set[c] = true
		}
	}
	return &capabilitySet{advertised: capabilities, set: set}
}

func (c *capabilitySet) has(name string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.set[name]
}

// applyAck restricts the set to the Hub-negotiated intersection of advertised capabilities.
func (c *capabilitySet) applyAck(ack helloAck) {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := map[string]bool{}
	for _, advertised := range c.advertised {
		for _, negotiated := range ack.Capabilities {
			if negotiated == advertised {
				next[advertised] = true
			}
		}
	}
	c.set = next
}

type enrollRequest struct {
	Token           string   `json:"token"`
	Hostname        string   `json:"hostname"`
	Version         string   `json:"version"`
	ProtocolVersion int      `json:"protocolVersion"`
	Capabilities    []string `json:"capabilities"`
}

type config struct {
	HubURL, StatePath, ProcRoot, DiskPath string
	Interval                              time.Duration
	AllowedServices                       map[string]bool
	ConfigFiles                           []string
	ConfigDiffs                           bool
	Docker                                bool
	WorkloadDocker                        bool
	WorkloadSystemd                       bool
	SystemdUnit                           string
	QueuePath                             string
	MaxQueueEntries                       int
	MaxQueueAge                           time.Duration
	SecurityPortDrift                     bool
	SecurityInterval                      time.Duration
	SecurityFail2BanLog                   string
	SecurityCrowdSecURL                   string
	SecurityCrowdSecAPIKey                string
	SecurityFIMPaths                      []string
	SecurityQueuePath                     string
	SecurityStatePath                     string
}
type safeConn struct {
	mu sync.Mutex
	ws *websocket.Conn
	// seq is the per-connection monotonic envelope sequence number, stamped on every
	// outbound frame together with a unique msgId so the Hub can drop replays (4005).
	seq uint64
}

// stampEnvelope marshals v and adds the envelope-level replay fields: a strictly
// increasing per-connection `seq` and a fresh random `msgId`. The Hub strips both
// before its strict per-type validation and uses them for replay protection, so a
// duplicated or re-ordered delivery of the same frame is rejected instead of
// double-processed. The sequence resets on each new connection, which is exactly the
// reconnect boundary, so valid reconnects are unaffected.
func (c *safeConn) stampEnvelope(v interface{}) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var envelope map[string]interface{}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	c.seq++
	envelope["seq"] = c.seq
	msgID := make([]byte, 16)
	if _, err := crand.Read(msgID); err != nil {
		return nil, err
	}
	envelope["msgId"] = hex.EncodeToString(msgID)
	return json.Marshal(envelope)
}

func (c *safeConn) send(v interface{}) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	data, err := c.stampEnvelope(v)
	if err != nil {
		return err
	}
	_ = c.ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return c.ws.WriteMessage(websocket.TextMessage, data)
}

// ping sends a WebSocket control ping under the same mutex as send, so concurrent
// writers never interleave frames; the Hub answers with a pong automatically.
func (c *safeConn) ping() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	deadline := time.Now().Add(5 * time.Second)
	_ = c.ws.SetWriteDeadline(deadline)
	return c.ws.WriteControl(websocket.PingMessage, nil, deadline)
}

// pong answers a Hub ping under the same mutex (gorilla's default ping handler does this;
// once SetPingHandler is overridden the reply is our responsibility).
func (c *safeConn) pong(appData string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	deadline := time.Now().Add(5 * time.Second)
	_ = c.ws.SetWriteDeadline(deadline)
	return c.ws.WriteControl(websocket.PongMessage, []byte(appData), deadline)
}

// WebSocket liveness tuning: the read deadline is extended whenever a pong (or ping)
// arrives, and a ping is sent every pingPeriod so a silently partitioned TCP connection
// is detected within roughly pongWait instead of hanging forever.
var (
	pongWait   = 60 * time.Second
	pingPeriod = 25 * time.Second
)

// Reconnect backoff: bounded exponential growth from reconnectMinDelay to
// reconnectMaxDelay with up to +50% jitter, reset after a successful handshake.
const (
	reconnectMinDelay = 2 * time.Second
	reconnectMaxDelay = 60 * time.Second
	// credentialRejectedDelay is the minimum wait after the Hub answers the upgrade
	// with HTTP 401 (revoked or rotated credential) before trying again.
	credentialRejectedDelay = 60 * time.Second
)

// transportSessionTTL is how long one WebSocket transport session may live before the
// agent tears it down and reconnects, which re-authenticates on the HTTP upgrade. The
// Hub enforces the same max TTL server-side and closes with code 4006; the agent
// refreshes proactively so a valid long-running monitor crosses the boundary cleanly.
var transportSessionTTL = time.Duration(clampInt(env("OPSPILOT_TRANSPORT_TTL_SECONDS", "21600"), 60, 30*86400, 21600)) * time.Second

// Hub close codes that end a connection for protocol reasons (see @opspilot/contracts):
// 4005 replayed frame, 4006 transport session TTL exceeded, 4007 telemetry flood.
const (
	closeReplayDetected     = 4005
	closeSessionTTLExceeded = 4006
	closeTelemetryFlood     = 4007
)

// nextReconnectDelay returns the base backoff for the given failed attempt count
// (0-based): 2s, 4s, 8s, 16s, 32s, then capped at 60s.
func nextReconnectDelay(attempt int) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	if attempt > 62 {
		return reconnectMaxDelay
	}
	d := reconnectMinDelay << attempt
	if d <= 0 || d > reconnectMaxDelay {
		return reconnectMaxDelay
	}
	return d
}

// reconnectDelay computes the actual wait before the next dial: base backoff plus
// up to +50% jitter. A credential rejection (HTTP 401) always waits at least 60s.
func reconnectDelay(attempt int, httpStatus int, jitter func() float64) time.Duration {
	base := nextReconnectDelay(attempt)
	delay := base
	if jitter != nil {
		delay += time.Duration(jitter() * float64(base/2))
	}
	if httpStatus == http.StatusUnauthorized && delay < credentialRejectedDelay {
		delay = credentialRejectedDelay
	}
	return delay
}
func env(k, fallback string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return fallback
}
func splitCSV(v string) []string {
	var out []string
	for _, x := range strings.Split(v, ",") {
		x = strings.TrimSpace(x)
		if x != "" {
			out = append(out, x)
		}
	}
	return out
}
func readConfig() config {
	home, _ := os.UserHomeDir()
	if home == "" {
		home = "/tmp"
	}
	seconds, _ := strconv.Atoi(env("OPSPILOT_INTERVAL_SECONDS", "15"))
	if seconds < 5 {
		seconds = 5
	}
	if seconds > 3600 {
		seconds = 3600
	}
	allowed := map[string]bool{}
	for _, s := range splitCSV(env("OPSPILOT_ALLOWED_SERVICES", "nginx,docker,sshd")) {
		if regexp.MustCompile(`^[a-zA-Z0-9_.@-]{1,80}$`).MatchString(s) {
			allowed[s] = true
		}
	}
	// The explicitly opted-in systemd unit is a local operator decision, so it is
	// always allowlisted for service_status/recent_logs diagnostics when it is set
	// and valid. This only adds that one unit; every other service still requires an
	// explicit OPSPILOT_ALLOWED_SERVICES entry and un-allowlisted names stay rejected.
	unit := os.Getenv("OPSPILOT_SYSTEMD_UNIT")
	if systemdUnitName.MatchString(unit) {
		allowed[unit] = true
	}
	statePath := env("OPSPILOT_AGENT_STATE_PATH", filepath.Join(home, ".local", "share", "opspilot-agent", "identity.json"))
	// Stage 2 security collectors: all opt-in, all read-only. Invalid values disable the
	// specific collector with a logged warning instead of failing the agent startup.
	securityFail2BanLog := strings.TrimSpace(os.Getenv("OPSPILOT_SECURITY_FAIL2BAN_LOG"))
	if securityFail2BanLog != "" && !filepath.IsAbs(securityFail2BanLog) {
		log.Printf("ignoring OPSPILOT_SECURITY_FAIL2BAN_LOG: must be an absolute path")
		securityFail2BanLog = ""
	}
	securityCrowdSecURL := strings.TrimSpace(os.Getenv("OPSPILOT_SECURITY_CROWDSEC_URL"))
	if securityCrowdSecURL != "" && !validLoopbackCrowdSecURL(securityCrowdSecURL) {
		log.Printf("ignoring OPSPILOT_SECURITY_CROWDSEC_URL: only loopback http(s) URLs are allowed")
		securityCrowdSecURL = ""
	}
	// Stage 2 durability: the bounded security event queue and the persistent
	// FIM/port-drift baseline live alongside the agent state file by default.
	// OPSPILOT_SECURITY_QUEUE_PATH / OPSPILOT_SECURITY_STATE_PATH override the
	// locations; "none" disables persistence (bounded in-memory behavior).
	stateDir := filepath.Dir(statePath)
	securityQueuePath := strings.TrimSpace(os.Getenv("OPSPILOT_SECURITY_QUEUE_PATH"))
	if securityQueuePath == "" {
		securityQueuePath = filepath.Join(stateDir, securityQueueFileName)
	}
	securityStatePath := strings.TrimSpace(os.Getenv("OPSPILOT_SECURITY_STATE_PATH"))
	if securityStatePath == "" {
		securityStatePath = filepath.Join(stateDir, securityStateFileName)
	}
	return config{HubURL: strings.TrimRight(env("OPSPILOT_HUB_URL", "http://localhost:3001"), "/"), StatePath: statePath, ProcRoot: env("OPSPILOT_PROC_ROOT", "/proc"), DiskPath: env("OPSPILOT_DISK_PATH", "/"), Interval: time.Duration(seconds) * time.Second, AllowedServices: allowed, ConfigFiles: splitCSV(env("OPSPILOT_CONFIG_FILES", "")), ConfigDiffs: env("OPSPILOT_CONFIG_DIFFS", "false") == "true", Docker: env("OPSPILOT_ENABLE_DOCKER", "false") == "true", WorkloadDocker: env("OPSPILOT_WORKLOADS_DOCKER", "false") == "true", WorkloadSystemd: env("OPSPILOT_WORKLOADS_SYSTEMD", "false") == "true", SystemdUnit: unit,
		QueuePath:       env("OPSPILOT_QUEUE_PATH", filepath.Join(filepath.Dir(statePath), "queue.jsonl")),
		MaxQueueEntries: clampInt(env("OPSPILOT_QUEUE_MAX_ENTRIES", "2000"), 1, 100_000, 2000),
		MaxQueueAge:     time.Duration(clampInt(env("OPSPILOT_QUEUE_MAX_AGE_SECONDS", "86400"), 60, 604_800, 86_400)) * time.Second,
		SecurityPortDrift:      env("OPSPILOT_SECURITY_PORT_DRIFT", "false") == "true",
		SecurityInterval:       time.Duration(clampInt(env("OPSPILOT_SECURITY_INTERVAL_SECONDS", "30"), 10, 300, 30)) * time.Second,
		SecurityFail2BanLog:    securityFail2BanLog,
		SecurityCrowdSecURL:    securityCrowdSecURL,
		SecurityCrowdSecAPIKey: os.Getenv("OPSPILOT_SECURITY_CROWDSEC_API_KEY"),
		SecurityFIMPaths:       parseSecurityFIMPaths(os.Getenv("OPSPILOT_SECURITY_FIM_PATHS")),
		SecurityQueuePath:      securityQueuePath,
		SecurityStatePath:      securityStatePath,
	}
}

func clampInt(raw string, min, max, fallback int) int {
	v, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || v < min || v > max {
		return fallback
	}
	return v
}
func readIdentity(path string) (identity, error) {
	var id identity
	b, err := os.ReadFile(path)
	if err != nil {
		return id, err
	}
	err = json.Unmarshal(b, &id)
	if !validIdentity(id) {
		return id, errors.New("invalid agent identity")
	}
	return id, err
}
func saveIdentity(path string, id identity) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	b, err := json.Marshal(id)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".identity-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

var agentIDPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func validIdentity(id identity) bool {
	return agentIDPattern.MatchString(id.AgentID) && strings.TrimSpace(id.AgentSecret) != ""
}
func enroll(cfg config) (identity, error) {
	var id identity
	token := os.Getenv("OPSPILOT_ENROLL_TOKEN")
	if token == "" {
		return id, errors.New("set OPSPILOT_ENROLL_TOKEN to a fresh one-time token")
	}
	hostname, _ := os.Hostname()
	payload, _ := json.Marshal(enrollRequest{Token: token, Hostname: hostname, Version: agentVersion, ProtocolVersion: protocolVersion, Capabilities: capabilitiesFor(cfg)})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.HubURL+"/api/agents/enroll", bytes.NewReader(payload))
	if err != nil {
		return id, errors.New("invalid enrollment request")
	}
	req.Header.Set("content-type", "application/json")
	client, err := hubHTTPClient()
	if err != nil {
		return id, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return id, errors.New("enrollment request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		return id, fmt.Errorf("enrollment rejected: HTTP %d", resp.StatusCode)
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&id); err != nil || !validIdentity(id) {
		return identity{}, errors.New("invalid enrollment response")
	}
	return id, nil
}
func wsAddress(base string) (string, error) {
	parsed, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	default:
		return "", errors.New("Hub URL must start with http:// or https://")
	}
	parsed.Path = "/api/agents/connect"
	parsed.RawQuery = ""
	return parsed.String(), nil
}
func loadOrEnroll(cfg config) (identity, error) {
	id, err := readIdentity(cfg.StatePath)
	if os.IsNotExist(err) {
		id, err = enroll(cfg)
		if err != nil {
			return id, err
		}
		if err = saveIdentity(cfg.StatePath, id); err != nil {
			return id, err
		}
		log.Printf("Agent enrolled; identity saved at %s", cfg.StatePath)
	}
	return id, err
}

// EnrollOnly persists an identity without starting the reconnect loop.
func EnrollOnly() error {
	raw := os.Getenv("OPSPILOT_HUB_URL")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery ||
		u.Fragment != "" || strings.ContainsAny(raw, "?#\\\r\n\t ") {
		return errors.New("enroll requires an HTTPS Hub origin without credentials, path, query or fragment")
	}
	_, err = loadOrEnroll(readConfig())
	return err
}

// startTelemetrySampler queues an initial sample synchronously and then samples on
// cfg.Interval until ctx is cancelled or the returned stop function is called. Calling
// stop cancels the sampler and waits for the background goroutine to finish any
// in-flight disk write before returning.
func startTelemetrySampler(ctx context.Context, cfg config, sampler *cpuSampler, queue *diskQueue, notify chan<- struct{}) func() {
	samplerCtx, cancel := context.WithCancel(ctx)
	pushSample := func() bool {
		if samplerCtx.Err() != nil {
			return false
		}
		t, ok := sample(cfg, sampler)
		if !ok {
			return false
		}
		if samplerCtx.Err() != nil {
			return false
		}
		if err := queue.push(t); err != nil {
			log.Printf("telemetry queue write failed: %v", err)
			return false
		}
		select {
		case notify <- struct{}{}:
		default:
		}
		return true
	}
	// The first CPU read only primes the delta and is not queued. Read again
	// immediately so a real sample is waiting before Interval; connect can flush
	// it without waiting OPSPILOT_INTERVAL_SECONDS.
	if !pushSample() {
		pushSample()
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(cfg.Interval)
		defer tick.Stop()
		for {
			select {
			case <-samplerCtx.Done():
				return
			case <-tick.C:
				if samplerCtx.Err() != nil {
					return
				}
				pushSample()
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

func Run() error {
	return RunContext(context.Background())
}

// RunContext runs the reconnecting monitor until ctx is cancelled (SIGINT/SIGTERM),
// then shuts the sampler, connection and ping loops down cleanly and returns nil.
func RunContext(ctx context.Context) error {
	cfg := readConfig()
	id, err := loadOrEnroll(cfg)
	if err != nil {
		return err
	}
	endpoint, err := wsAddress(cfg.HubURL)
	if err != nil {
		return err
	}
	sampler := newCPUSampler(cfg.ProcRoot)
	// One sampler, started once. If the queue file cannot be opened, an in-memory
	// queue keeps the same push/flush API so sampling does not grow a second ticker.
	queue, err := openQueue(cfg.QueuePath, cfg.MaxQueueEntries, cfg.MaxQueueAge)
	if err != nil {
		log.Printf("telemetry queue unavailable (%v); buffering samples in memory", err)
		queue = openMemoryQueue(cfg.MaxQueueEntries, cfg.MaxQueueAge)
	}
	notify := make(chan struct{}, 1)
	stopSampler := startTelemetrySampler(ctx, cfg, sampler, queue, notify)
	defer stopSampler()
	// Stage 2 security durability: one collector and one bounded durable queue for the
	// whole process lifetime, so events detected during socket disconnects are buffered
	// into the queue instead of missed, and FIM/port-drift baselines survive reconnects
	// and restarts. Collection runs on its own ticker, independent of the connection.
	var secQueue *securityEventQueue
	if securityCollectorsEnabled(cfg) {
		secQueue, err = openSecurityEventQueue(cfg.SecurityQueuePath, securityQueueDefaultMaxEntries, securityQueueMaxEventAge)
		if err != nil {
			log.Printf("security event queue unavailable (%v); buffering events in memory", err)
			secQueue = openMemorySecurityEventQueue(securityQueueDefaultMaxEntries, securityQueueMaxEventAge)
		}
		store := openSecurityStateStore(cfg.SecurityStatePath)
		collector := newSecurityCollector(cfg, store)
		stopSecurity := startSecurityCollectorLoop(ctx, cfg, collector, secQueue, notify)
		defer stopSecurity()
	}
	dialer, err := websocketDialer()
	if err != nil {
		return err
	}
	log.Printf("OpsPilot agent starting; hub=%s interval=%s", cfg.HubURL, cfg.Interval)
	attempt := 0
	for {
		if ctx.Err() != nil {
			log.Print("Shutdown signal received; agent stopping")
			return nil
		}
		header := http.Header{}
		header.Set("Authorization", "Bearer "+id.AgentSecret)
		header.Set("X-OpsPilot-Agent-ID", id.AgentID)
		conn, response, err := dialer.Dial(endpoint, header)
		status := 0
		if response != nil {
			status = response.StatusCode
		}
		if err != nil {
			if status == http.StatusUnauthorized {
				log.Printf("credential rejected: HTTP 401 (agent secret revoked or rotated); waiting %s before retry", credentialRejectedDelay)
			} else if response != nil {
				log.Printf("websocket denied: HTTP %d", status)
			}
			delay := reconnectDelay(attempt, status, rand.Float64)
			log.Printf("connection failed: %v; retrying in %s", err, delay.Round(time.Millisecond))
			if !sleepContext(ctx, delay) {
				log.Print("Shutdown signal received; agent stopping")
				return nil
			}
			attempt++
			continue
		}
		// Handshake completed: reset the backoff so the next outage starts from the minimum delay.
		attempt = 0
		log.Print("Connected to OpsPilot Hub")
		runConnection(ctx, conn, cfg, queue, secQueue, notify)
		if ctx.Err() != nil {
			log.Print("Shutdown signal received; agent stopping")
			return nil
		}
		delay := reconnectDelay(attempt, 0, rand.Float64)
		log.Printf("Disconnected; retrying in %s", delay.Round(time.Millisecond))
		if !sleepContext(ctx, delay) {
			log.Print("Shutdown signal received; agent stopping")
			return nil
		}
		attempt++
	}
}

// sleepContext waits for d or until ctx is done; returns false when ctx finished first.
func sleepContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// scheduledTask is one periodic frame. A non-empty capability is sent only when
// caps.has reports it. An empty capability is not a negotiated name: the scheduler
// runs that task on every connection.
type scheduledTask struct {
	interval   time.Duration
	capability string
	next       time.Time
	run        func() bool
	nextDelay  func(now time.Time) time.Duration
}

func runScheduler(ctx context.Context, cancel context.CancelFunc, ws *websocket.Conn, caps *capabilitySet, tasks []scheduledTask, notify chan struct{}) {
	if notify == nil {
		notify = make(chan struct{})
	}
	scheduleNext := func(task *scheduledTask, now time.Time) {
		d := task.interval
		if task.nextDelay != nil {
			d = task.nextDelay(now)
		}
		if d < 0 {
			d = 0
		}
		task.next = now.Add(d)
	}
	fire := func(task *scheduledTask) bool {
		if task.capability != "" && !caps.has(task.capability) {
			return true
		}
		if task.run() {
			return true
		}
		cancel()
		_ = ws.Close()
		return false
	}
	for i := range tasks {
		if ctx.Err() != nil {
			return
		}
		if !fire(&tasks[i]) {
			return
		}
		scheduleNext(&tasks[i], time.Now())
	}
	for {
		now := time.Now()
		soonest := time.Time{}
		for i := range tasks {
			if soonest.IsZero() || tasks[i].next.Before(soonest) {
				soonest = tasks[i].next
			}
		}
		wait := time.Duration(0)
		if !soonest.IsZero() {
			wait = soonest.Sub(now)
			if wait < 0 {
				wait = 0
			}
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-notify:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			if ctx.Err() != nil {
				return
			}
			for i := range tasks {
				// Telemetry wakes on every sample; security_events wakes when the
				// collector loop buffered new events (and on inbound Hub frames).
				// Both stay capability-gated inside fire.
				if tasks[i].capability != "telemetry" && tasks[i].capability != "security_events" {
					continue
				}
				if !fire(&tasks[i]) {
					return
				}
				scheduleNext(&tasks[i], time.Now())
			}
		case <-timer.C:
			if ctx.Err() != nil {
				return
			}
			now = time.Now()
			for i := range tasks {
				if tasks[i].next.After(now) {
					continue
				}
				if !fire(&tasks[i]) {
					return
				}
				scheduleNext(&tasks[i], time.Now())
			}
		}
	}
}

func runConnection(ctx context.Context, ws *websocket.Conn, cfg config, queue *diskQueue, secQueue *securityEventQueue, notify chan struct{}) {
	defer ws.Close()
	conn := &safeConn{ws: ws}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	// Graceful shutdown: closing the socket unblocks the read loop and stops the scheduler.
	stopOnDone := context.AfterFunc(ctx, func() { _ = ws.Close() })
	defer stopOnDone()
	// Transport max-TTL: close this socket when the session reaches its TTL so the
	// outer loop reconnects and re-authenticates instead of being closed mid-stream.
	ttlTimer := time.AfterFunc(transportSessionTTL, func() {
		log.Printf("transport session reached max TTL %s; reconnecting to re-authenticate", transportSessionTTL)
		_ = ws.Close()
	})
	defer ttlTimer.Stop()
	caps := newCapabilitySet(capabilitiesFor(cfg)...)
	connGen := uint64(0)
	if queue != nil {
		connGen = queue.beginConnection()
		defer queue.endConnection(connGen)
	}
	var bgWG sync.WaitGroup
	defer func() {
		cancel()
		_ = ws.Close()
		bgWG.Wait()
	}()
	confirmQueue := func() {
		if queue == nil {
			return
		}
		if err := queue.confirmInflight(connGen); err != nil {
			log.Printf("telemetry queue persist failed: %v", err)
		}
	}

	// Liveness: any inbound frame (hello_ack, diagnostic requests, and the Hub's pings,
	// which gorilla answers and surfaces to the ping handler) extends the read deadline.
	// A ping or pong after a flush shows the write stayed on this socket, so the
	// in-flight telemetry batch can leave the queue.
	ws.SetReadLimit(64 * 1024)
	_ = ws.SetReadDeadline(time.Now().Add(pongWait))
	ws.SetPingHandler(func(appData string) error {
		_ = ws.SetReadDeadline(time.Now().Add(pongWait))
		confirmQueue()
		return conn.pong(appData)
	})
	ws.SetPongHandler(func(appData string) error {
		confirmQueue()
		return ws.SetReadDeadline(time.Now().Add(pongWait))
	})
	// Send pings on a ticker so a silent partition fails the read deadline within ~pongWait.
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		tick := time.NewTicker(pingPeriod)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if ctx.Err() != nil {
					return
				}
				if err := conn.ping(); err != nil {
					log.Printf("ping failed: %v", err)
					cancel()
					_ = ws.Close() // unblock the read loop
					return
				}
			}
		}
	}()

	// Report wire protocol version and capabilities first; the Hub answers with hello_ack.
	if err := conn.send(helloMessage{Type: "hello", ProtocolVersion: protocolVersion, AgentVersion: agentVersion, Capabilities: capabilitiesFor(cfg)}); err != nil {
		log.Printf("hello send failed: %v", err)
		return
	}

	// One scheduler for every periodic frame. workloads and config_diffs are held until
	// hello_ack lists them, so the scheduler's connect tick does not emit them. telemetry
	// and systemd_status do, when negotiated. workload_inventory is sent only when a
	// collector flag is on and the ack includes workloads: ok, unsupported, or unavailable
	// on that ack (the connect report) and again every workloadInterval. Flags off, or an
	// ack that omits workloads, sends no frame at all, including no status "disabled" announcement.
	drift := newDriftTracker()
	poller := newSystemdPoller(time.Second)
	// sendWorkloads collects and sends one inventory frame. The ack handler and the
	// scheduler can both cross the connect boundary; busy/skipUntil collapses that into
	// a single collection. Later interval ticks are farther apart than the skip window.
	var workloadMu sync.Mutex
	var workloadBusy bool
	var workloadSkipUntil time.Time
	sendWorkloads := func() bool {
		workloadMu.Lock()
		if workloadBusy || time.Now().Before(workloadSkipUntil) {
			workloadMu.Unlock()
			return true
		}
		workloadBusy = true
		workloadMu.Unlock()
		defer func() {
			workloadMu.Lock()
			workloadBusy = false
			workloadSkipUntil = time.Now().Add(2 * time.Second)
			workloadMu.Unlock()
		}()
		report := collectWorkloads(ctx, cfg, systemdManagerBooted(), runBoundedCommand, poller.command)
		if ctx.Err() != nil {
			return false
		}
		if err := conn.send(report); err != nil {
			log.Printf("workload inventory send failed: %v", err)
			return false
		}
		return true
	}
	hostSignals := newHostSignalCollector(cfg.ProcRoot, cfg.Interval)
	tasks := []scheduledTask{
		{
			interval:   cfg.Interval,
			capability: "telemetry",
			run: func() bool {
				return flushQueue(conn, queue)
			},
			nextDelay: func(now time.Time) time.Duration {
				if queue == nil || queue.pacer == nil {
					return cfg.Interval
				}
				hasMore, nextHashes := queue.hasPendingUnsent(connGen)
				return queue.pacer.nextAllowedDelay(now, nextHashes, hasMore, cfg.Interval)
			},
		},
		{
			interval:   driftInterval,
			capability: "config_diffs",
			run: func() bool {
				return drift.sync(conn, cfg, caps)
			},
		},
		{
			interval:   systemdInterval,
			capability: "systemd_status",
			run: func() bool {
				booted := systemdManagerBooted()
				var inv collectorResult
				if cfg.SystemdUnit != "" && systemdUnitName.MatchString(cfg.SystemdUnit) {
					if ctx.Err() != nil {
						return false
					}
					inv = collectSystemdInventory(ctx, booted, poller.command)
					if ctx.Err() != nil {
						return false
					}
				}
				report := collectSystemd(ctx, cfg.SystemdUnit, inv, booted, runBoundedCommand)
				if ctx.Err() != nil {
					return false
				}
				if err := conn.send(report); err != nil {
					log.Printf("systemd status send failed: %v", err)
					return false
				}
				return true
			},
		},
		{
			interval:   workloadInterval,
			capability: "workloads",
			run:        sendWorkloads,
		},
		{
			interval:   cfg.Interval,
			capability: "host_signals",
			run: func() bool {
				if ctx.Err() != nil {
					return false
				}
				frame := hostSignals.collect()
				if ctx.Err() != nil {
					return false
				}
				if err := conn.send(frame); err != nil {
					log.Printf("host signals send failed: %v", err)
					return false
				}
				return true
			},
		},
	}
	// Stage 2 security signals: the collectors run on their own ticker outside this
	// connection (startSecurityCollectorLoop) and buffer into secQueue; this task only
	// flushes the queue. The scheduler's capability gate holds every frame until
	// hello_ack negotiates "security_events" (capabilitiesRequiringAck), so queued
	// events are never transmitted before negotiation and stay queued across reconnects.
	if secQueue != nil {
		tasks = append(tasks, scheduledTask{
			interval:   cfg.SecurityInterval,
			capability: "security_events",
			run: func() bool {
				if ctx.Err() != nil {
					return false
				}
				return flushSecurityEventQueue(conn, secQueue)
			},
		})
	}
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		runScheduler(ctx, cancel, ws, caps, tasks, notify)
	}()
	for {
		var envelope struct {
			Type             string   `json:"type"`
			RequestID        string   `json:"requestId"`
			Tool             string   `json:"tool"`
			Service          string   `json:"service"`
			ProtocolVersion  int      `json:"protocolVersion"`
			Capabilities     []string `json:"capabilities"`
			Reason           string   `json:"reason"`
			Rejected         int      `json:"rejected"`
			RetryAfterSecond int      `json:"retryAfterSeconds"`
		}
		if err := ws.ReadJSON(&envelope); err != nil {
			var closeErr *websocket.CloseError
			if errors.As(err, &closeErr) {
				switch closeErr.Code {
				case closeReplayDetected:
					log.Printf("hub closed the socket: replayed frame detected (4005); reconnecting")
				case closeSessionTTLExceeded:
					log.Printf("hub closed the socket: transport session TTL exceeded (4006); re-authenticating")
				case closeTelemetryFlood:
					log.Printf("hub closed the socket: telemetry quota exceeded (4007); reconnecting")
				}
			}
			return
		}
		wakeTelemetry := func() {
			if notify != nil {
				select {
				case notify <- struct{}{}:
				default:
				}
			}
		}
		switch envelope.Type {
		case "hello_ack":
			// hello_ack answers our initial hello, not subsequent telemetry writes that may
			// have raced ahead of it on the socket, so do not confirmQueue() here.
			wakeTelemetry()
			caps.applyAck(helloAck{Type: envelope.Type, ProtocolVersion: envelope.ProtocolVersion, Capabilities: envelope.Capabilities})
			// Re-sync after negotiation so snapshots are only sent when the Hub actually
			// negotiated "config_diffs" (no-op when nothing changed since connect).
			if !drift.sync(conn, cfg, caps) {
				return
			}
			// Emit the connect-time inventory once workloads is negotiated. The scheduler
			// tick before this ack skipped it; sendWorkloads collapses an in-flight overlap.
			if caps.has("workloads") && !sendWorkloads() {
				return
			}
			// Flush buffered security events now that the capability is negotiated;
			// events collected while disconnected leave the queue only after a
			// successful send. An ack that omits security_events flushes nothing.
			if caps.has("security_events") && secQueue != nil {
				if !flushSecurityEventQueue(conn, secQueue) {
					return
				}
			}
		case "frame_rejected":
			// Do NOT confirmQueue() or notify on rejection: the Hub dropped the frame(s), so
			// in-flight samples must stay queued and telemetry sending must back off per retryAfterSeconds.
			if queue != nil {
				queue.disarmInflight(connGen)
				if queue.pacer != nil {
					var pause time.Duration
					if envelope.RetryAfterSecond > 0 {
						pause = time.Duration(envelope.RetryAfterSecond) * time.Second
					} else if envelope.Reason == "rate_limited" || envelope.Reason == "work_quota" {
						pause = telemetryDefaultBackoff
					}
					if pause > 0 {
						queue.pacer.pauseFor(pause)
					}
				}
			}
			log.Printf("hub rejected a frame: reason=%s rejected=%d retryAfterSeconds=%d", envelope.Reason, envelope.Rejected, envelope.RetryAfterSecond)
		case "diagnostic_request":
			confirmQueue()
			wakeTelemetry()
			if len(envelope.RequestID) > 100 || !caps.has("diagnostics") {
				continue
			}
			request := diagnosticRequest{Type: envelope.Type, RequestID: envelope.RequestID, Tool: envelope.Tool, Service: envelope.Service}
			go func(r diagnosticRequest) {
				ok, out := inspect(cfg, r)
				content := boundDiagnosticContent(r.Tool, redact(out), maxDiagnosticResultContentChars)
				res := diagnosticResult{Type: "diagnostic_result", RequestID: r.RequestID, Tool: r.Tool, Ok: ok, Content: content}
				if err := conn.send(res); err != nil {
					log.Printf("result send failed: %v", err)
				}
			}(request)
		default:
			confirmQueue()
			wakeTelemetry()
		}
	}
}

// sample reports one telemetry frame. ok is false when a required probe fails or the
// CPU sampler has only primed its delta; the caller must not queue that tick. A real
// zero percent is ok.
func sample(cfg config, cpu *cpuSampler) (telemetry, bool) {
	cpuPct, okCPU := cpu.percent()
	mem, okMem := memoryPercent(cfg.ProcRoot)
	disk, okDisk := diskPercent(cfg.DiskPath)
	rx, tx, okNet := networkBytes(cfg.ProcRoot)
	up, okUp := uptime(cfg.ProcRoot)
	if !okCPU || !okMem || !okDisk || !okNet || !okUp {
		return telemetry{}, false
	}
	return telemetry{Type: "telemetry", Timestamp: time.Now().UTC().Format(time.RFC3339), CPUPercent: cpuPct, MemoryPercent: mem, DiskPercent: disk, NetworkRxBytes: rx, NetworkTxBytes: tx, UptimeSeconds: up, ConfigHashes: configHashes(cfg.ConfigFiles)}, true
}

const (
	// maxDiagnosticResultContentChars matches MAX_DIAGNOSTIC_RESULT_CONTENT_CHARS in @opspilot/contracts (UTF-16 code units).
	maxDiagnosticResultContentChars = 16000
	// topProcessesMaxLines matches DIAGNOSTIC_MINIMIZATION_RULES.top_processes.maxLines.
	topProcessesMaxLines = 64
	// topProcessesDrainCap bounds total stdout drained from ps before aborting.
	topProcessesDrainCap = 4 * 1024 * 1024
	// logTailDrainCap bounds total stdout+stderr drained from log tools before aborting.
	logTailDrainCap = 4 * 1024 * 1024
)

func runTimedDiagnosticCommand(stdout, stderr io.Writer, args ...string) error {
	if len(args) == 0 {
		return errors.New("no command")
	}
	ctx, cancel := context.WithTimeout(context.Background(), workloadCmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	cmd.Env = []string{"LC_ALL=C"}
	cmd.WaitDelay = 100 * time.Millisecond
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		return context.DeadlineExceeded
	}
	return err
}

// tailByteCapture retains the trailing maxBytes written to it while draining up
// to drainCap total bytes so log commands with large stdout or stderr succeed
// without tripping boundedOutput's early cap error.
type tailByteCapture struct {
	mu       sync.Mutex
	buf      []byte
	maxBytes int
	pos      int
	wrapped  bool
	drained  int
	drainCap int
}

func (t *tailByteCapture) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	origLen := len(p)
	if t.drained+origLen > t.drainCap {
		return 0, errors.New("output cap exceeded")
	}
	t.drained += origLen
	if origLen == 0 || t.maxBytes <= 0 {
		return origLen, nil
	}
	if origLen >= t.maxBytes {
		if origLen > t.maxBytes || t.pos > 0 || t.wrapped {
			t.wrapped = true
		}
		if len(t.buf) < t.maxBytes {
			t.buf = make([]byte, t.maxBytes)
		}
		copy(t.buf, p[origLen-t.maxBytes:])
		t.pos = 0
		return origLen, nil
	}
	if !t.wrapped {
		if len(t.buf)+origLen <= t.maxBytes {
			t.buf = append(t.buf, p...)
			t.pos = len(t.buf) % t.maxBytes
			return origLen, nil
		}
		if len(t.buf) < t.maxBytes {
			full := make([]byte, t.maxBytes)
			copy(full, t.buf)
			t.pos = len(t.buf)
			t.buf = full
		}
	}
	t.wrapped = true
	n := copy(t.buf[t.pos:], p)
	if n < origLen {
		copy(t.buf, p[n:])
		t.pos = origLen - n
	} else {
		t.pos = (t.pos + n) % t.maxBytes
	}
	return origLen, nil
}

func (t *tailByteCapture) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.wrapped {
		return string(t.buf)
	}
	out := make([]byte, len(t.buf))
	n := copy(out, t.buf[t.pos:])
	copy(out[n:], t.buf[:t.pos])
	// Wrapping can cut inside a multi-byte UTF-8 rune; drop leading continuation
	// bytes so valid UTF-8 output stays intact at the start.
	skip := 0
	for skip < len(out) && skip < utf8.UTFMax-1 && (out[skip]&0xC0) == 0x80 {
		skip++
	}
	return string(out[skip:])
}

// runTailBoundedCommand executes a fixed non-shell command with a 5s deadline,
// routing stdout and stderr through a shared tail ring buffer bounded to
// maxUTF16 UTF-16 code units while draining up to logTailDrainCap bytes.
// Sharing one writer prevents container stderr logs (e.g. docker logs) from
// tripping workloadStderrCap and preserves interleaved write ordering.
func runTailBoundedCommand(maxUTF16 int, args ...string) (bool, string) {
	bufCap := maxUTF16 * utf8.UTFMax
	if bufCap <= 0 {
		bufCap = maxDiagnosticResultContentChars * utf8.UTFMax
	}
	capture := tailByteCapture{maxBytes: bufCap, drainCap: logTailDrainCap}
	err := runTimedDiagnosticCommand(&capture, &capture, args...)
	text := boundTailUTF16(capture.String(), maxUTF16)
	if err != nil {
		return false, fmt.Sprintf("%v: %s", err, text)
	}
	return true, text
}

// headLineCapture writes at most maxLines newline-terminated lines and maxBytes
// into buf, then discards remaining writes up to drainCap so commands like ps on
// busy hosts exit cleanly instead of failing with an output-cap error.
type headLineCapture struct {
	buf      bytes.Buffer
	lines    int
	maxLines int
	maxBytes int
	drained  int
	drainCap int
	full     bool
}

func (h *headLineCapture) Write(p []byte) (int, error) {
	origLen := len(p)
	if h.drained+origLen > h.drainCap {
		return 0, errors.New("output cap exceeded")
	}
	h.drained += origLen
	if h.full {
		return origLen, nil
	}
	for len(p) > 0 {
		remaining := h.maxBytes - h.buf.Len()
		if remaining <= 0 || h.lines >= h.maxLines {
			h.full = true
			return origLen, nil
		}
		idx := bytes.IndexByte(p, '\n')
		if idx == -1 {
			chunk := p
			if len(chunk) > remaining {
				chunk = chunk[:remaining]
				h.full = true
			}
			h.buf.Write(chunk)
			break
		}
		line := p[:idx+1]
		if len(line) > remaining {
			h.buf.Write(line[:remaining])
			h.full = true
			break
		}
		h.buf.Write(line)
		h.lines++
		p = p[idx+1:]
		if h.lines >= h.maxLines {
			h.full = true
			break
		}
	}
	return origLen, nil
}

// runHeadBoundedCommand executes a fixed non-shell command with a 5s deadline,
// capturing at most maxLines lines / maxBytes of stdout while safely draining
// remaining stdout up to topProcessesDrainCap so unbounded commands like ps
// succeed on busy hosts.
func runHeadBoundedCommand(maxLines, maxBytes int, args ...string) (bool, string) {
	stdout := headLineCapture{maxLines: maxLines, maxBytes: maxBytes, drainCap: topProcessesDrainCap}
	var stderr boundedOutput
	stderr.cap = workloadStderrCap
	err := runTimedDiagnosticCommand(&stdout, &stderr, args...)
	text := stdout.buf.String()
	if stderrText := stderr.buf.String(); stderrText != "" {
		if text != "" && !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		text += stderrText
	}
	if err != nil {
		return false, fmt.Sprintf("%v: %s", err, text)
	}
	return true, text
}

func topProcesses() (bool, string) {
	return runHeadBoundedCommand(topProcessesMaxLines, maxDiagnosticResultContentChars, "ps", "-eo", "pid,ppid,comm,%cpu,%mem", "--sort=-%cpu")
}

func utf16UnitsForRune(r rune) int {
	if r > 0xFFFF {
		return 2
	}
	return 1
}

func boundTailUTF16(content string, maxUTF16 int) string {
	if maxUTF16 <= 0 {
		return ""
	}
	units := 0
	start := len(content)
	for start > 0 {
		r, size := utf8.DecodeLastRuneInString(content[:start])
		u := utf16UnitsForRune(r)
		if units+u > maxUTF16 {
			break
		}
		units += u
		start -= size
	}
	return content[start:]
}

// boundDiagnosticContent caps diagnostic content to maxUTF16 UTF-16 code units
// (matching JS string.length checked by Hub parseDiagnosticResult) on valid UTF-8
// rune boundaries, keeping the tail for log tools and the head for table/status tools.
func boundDiagnosticContent(tool, content string, maxUTF16 int) string {
	if maxUTF16 <= 0 {
		return ""
	}
	if tool == "recent_logs" || tool == "oom_events" || tool == "docker_logs" {
		return boundTailUTF16(content, maxUTF16)
	}
	units := 0
	end := 0
	for end < len(content) {
		r, size := utf8.DecodeRuneInString(content[end:])
		u := utf16UnitsForRune(r)
		if units+u > maxUTF16 {
			break
		}
		units += u
		end += size
	}
	return content[:end]
}

// commandResult runs one diagnostic or unit query through the bounded executor.
func commandResult(args ...string) (bool, string) {
	stdout, stderr, err := runBoundedCommand(context.Background(), args...)
	text := stdout
	if stderr != "" {
		if text != "" && !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		text += stderr
	}
	if err != nil {
		return false, fmt.Sprintf("%v: %s", err, text)
	}
	return true, text
}

func inspect(cfg config, r diagnosticRequest) (bool, string) {
	if r.Tool == "disk_usage" {
		return commandResult("df", "-P")
	}
	if r.Tool == "listening_ports" {
		return listeningPorts()
	}
	if r.Tool == "docker_status" {
		if !cfg.Docker {
			return false, "Docker inspection disabled by agent configuration"
		}
		return commandResult("docker", "ps", "--format", "{{.Names}} {{.Status}} {{.Ports}}")
	}
	if r.Tool == "top_processes" {
		return topProcesses()
	}
	if r.Tool == "oom_events" {
		return runTailBoundedCommand(maxDiagnosticResultContentChars, "journalctl", "-k", "--since", "-30min", "-n", "40", "--no-pager", "--output", "short-iso")
	}
	if r.Tool == "docker_logs" {
		if !cfg.Docker {
			return false, "Docker inspection disabled by agent configuration"
		}
		// The container name is the only variable and must match the strict
		// dockerContainerName pattern, so a leading "-" (option injection into
		// `docker logs`) or any unsafe character is rejected before execution.
		if !dockerContainerName.MatchString(r.Service) {
			return false, "Invalid container name"
		}
		return runTailBoundedCommand(maxDiagnosticResultContentChars, "docker", "logs", "--tail", "50", "--since", "15m", r.Service)
	}
	if r.Tool == "service_status" || r.Tool == "recent_logs" {
		if !cfg.AllowedServices[r.Service] {
			return false, "Service not allowlisted"
		}
		if r.Tool == "service_status" {
			return commandResult("systemctl", "is-active", r.Service)
		}
		return runTailBoundedCommand(maxDiagnosticResultContentChars, "journalctl", "-u", r.Service, "--since", "-15min", "-n", "50", "--no-pager", "--output", "short-iso")
	}
	return false, "Unknown diagnostic tool"
}

// listeningPorts prefers ss -lntp so the owning process is visible. When that
// command fails, ss -lnt still runs and the content says process owners are
// unavailable. Both commands failing stays a failure.
func listeningPorts() (bool, string) {
	if ok, out := commandResult("ss", "-lntp"); ok {
		return true, out
	}
	ok, out := commandResult("ss", "-lnt")
	if !ok {
		return false, out
	}
	return true, "Process owners unavailable.\n" + out
}

// redactRule pairs a secret pattern with its replacement; ${1} refers to capture group 1
// (the key/prefix to preserve). Applied in order by redact and redactWithCount.
type redactRule struct {
	re          *regexp.Regexp
	replacement string
}

// redactRules cover Bearer/Basic/Digest/Token/OAuth authorization, Cookie/Set-Cookie
// headers, password/passwd/pwd/api_key/token/secret assignments, *_PASSWORD/*_SECRET/
// *_KEY/*_TOKEN env/INI keys, AWS AKIA/ASIA keys, GitHub gh[pousr]_/github_pat_ tokens,
// PEM private key blocks, Slack xox* tokens, Stripe sk_live_/sk_test_/rk_live_/pk_live_
// keys, sk- API keys, JWTs and URL userinfo credentials (scheme://user:pass@host).
var redactRules = []redactRule{
	{regexp.MustCompile(`(?i)(authorization\s*[:=]\s*(?:bearer|basic|digest|token|oauth)\s+)\S+`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(?i)((?:set-)?cookie\s*[:=]\s*)[^\r\n]+`), "${1}[REDACTED_COOKIE]"},
	{regexp.MustCompile(`(?i)((?:password|passwd|pwd|api[_-]?key|token|secret)\s*[:=]\s*["']?)[^\s,;"']+`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(?i)\b([A-Za-z0-9_.-]*(?:password|secret|key|token)\s*[:=]\s*["']?)[^\s,;"']+`), "${1}[REDACTED]"},
	{regexp.MustCompile(`\b((?:AKIA|ASIA)[0-9A-Z]{16})\b`), "[REDACTED_AWS_KEY]"},
	{regexp.MustCompile(`\b(gh[pousr]_[A-Za-z0-9_]{20,})\b`), "[REDACTED_GITHUB_TOKEN]"},
	{regexp.MustCompile(`\b(github_pat_[A-Za-z0-9_]{20,})\b`), "[REDACTED_GITHUB_TOKEN]"},
	{regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`), "[REDACTED_PRIVATE_KEY]"},
	{regexp.MustCompile(`\b(xox[baprs]-[A-Za-z0-9-]{10,})\b`), "[REDACTED_SLACK_TOKEN]"},
	{regexp.MustCompile(`\b((?:sk_live|sk_test|rk_live|pk_live)_[A-Za-z0-9]{10,})\b`), "[REDACTED_STRIPE_KEY]"},
	{regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{16,})\b`), "[REDACTED]"},
	{regexp.MustCompile(`\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b`), "[REDACTED_JWT]"},
	{regexp.MustCompile(`([a-z][a-z0-9+.-]*://)([^\s/:@]+):([^\s@]+)@`), "${1}[REDACTED]:[REDACTED]@"},
}

func redact(raw string) string {
	for _, rule := range redactRules {
		raw = rule.re.ReplaceAllString(raw, rule.replacement)
	}
	return raw
}
func configHashes(paths []string) map[string]string {
	hashes := map[string]string{}
	for _, p := range paths {
		if len(hashes) >= 20 {
			break
		}
		if sum := configFileHash(p); sum != "" {
			hashes[p] = sum
		}
	}
	return hashes
}
func diskPercent(path string) (float64, bool) {
	var s syscall.Statfs_t
	if syscall.Statfs(path, &s) != nil || s.Blocks == 0 {
		return 0, false
	}
	return clamp(100 * float64(s.Blocks-s.Bavail) / float64(s.Blocks)), true
}
func clamp(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}
func parseMem(data []byte) map[string]uint64 {
	values := map[string]uint64{}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) >= 2 {
			n, err := strconv.ParseUint(f[1], 10, 64)
			if err == nil {
				values[strings.TrimSuffix(f[0], ":")] = n
			}
		}
	}
	return values
}
func memoryPercent(root string) (float64, bool) {
	data, err := os.ReadFile(filepath.Join(root, "meminfo"))
	if err != nil {
		return 0, false
	}
	m := parseMem(data)
	total, okTotal := m["MemTotal"]
	avail, okAvail := m["MemAvailable"]
	if !okTotal || !okAvail || total == 0 || avail > total {
		return 0, false
	}
	return clamp(100 * float64(total-avail) / float64(total)), true
}
func uptime(root string) (uint64, bool) {
	raw, err := os.ReadFile(filepath.Join(root, "uptime"))
	if err != nil {
		return 0, false
	}
	f := strings.Fields(string(raw))
	if len(f) == 0 {
		return 0, false
	}
	v, err := strconv.ParseFloat(f[0], 64)
	if err != nil || v < 0 {
		return 0, false
	}
	return uint64(v), true
}
func networkBytes(root string) (uint64, uint64, bool) {
	data, err := os.ReadFile(filepath.Join(root, "net", "dev"))
	if err != nil {
		return 0, 0, false
	}
	var rx, tx uint64
	parsed := false
	for _, line := range strings.Split(string(data), "\n") {
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 {
			continue
		}
		f := strings.Fields(parts[1])
		if len(f) < 16 {
			continue
		}
		r, errR := strconv.ParseUint(f[0], 10, 64)
		t, errT := strconv.ParseUint(f[8], 10, 64)
		if errR != nil || errT != nil {
			return 0, 0, false
		}
		parsed = true
		if strings.TrimSpace(parts[0]) == "lo" {
			continue
		}
		rx += r
		tx += t
	}
	if !parsed {
		return 0, 0, false
	}
	return rx, tx, true
}

type cpuSampler struct {
	root                string
	prevTotal, prevIdle uint64
	primed              bool
	mu                  sync.Mutex
}

func newCPUSampler(root string) *cpuSampler { return &cpuSampler{root: root} }

// percent returns the CPU delta since the previous successful read.
// The first successful read only primes that delta and returns ok=false.
// A missing file or a parse failure is also ok=false and does not move the baseline.
func (c *cpuSampler) percent() (float64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	raw, err := os.ReadFile(filepath.Join(c.root, "stat"))
	if err != nil {
		return 0, false
	}
	first := strings.SplitN(string(raw), "\n", 2)[0]
	fields := strings.Fields(first)
	if len(fields) < 6 || fields[0] != "cpu" {
		return 0, false
	}
	var total, idle uint64
	for i := 1; i < len(fields) && i <= 8; i++ {
		n, err := strconv.ParseUint(fields[i], 10, 64)
		if err != nil {
			return 0, false
		}
		total += n
		if i == 4 || i == 5 {
			idle += n
		}
	}
	if !c.primed {
		c.prevTotal = total
		c.prevIdle = idle
		c.primed = true
		return 0, false
	}
	dt, di := total-c.prevTotal, idle-c.prevIdle
	c.prevTotal = total
	c.prevIdle = idle
	if dt == 0 {
		return 0, true
	}
	return clamp(100 * float64(dt-di) / float64(dt)), true
}
