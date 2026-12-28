package agent

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Persistent, non-secret security baseline state (Stage 2 durability).
//
// securityStateStore persists the minimal baseline the opt-in collectors need to
// detect changes that happened while the agent was stopped or the host was rebooted:
// the listening-socket keys of the port-drift baseline and the path -> SHA-256 hex map
// of the FIM baseline. It never stores CrowdSec API keys, Fail2Ban log lines or FIM
// file contents — only socket keys and hash digests. The file is written atomically
// (temp file in the same directory + 0600 + rename), symlinks and non-regular files
// are refused via os.Lstat, the load size is capped, and a missing/corrupt/oversized
// file degrades to a fresh silent first-scan baseline with a logged warning — the
// agent never crashes over baseline state.

const (
	// securityStateFileName is the default state file name, derived alongside
	// OPSPILOT_AGENT_STATE_PATH unless OPSPILOT_SECURITY_STATE_PATH overrides it.
	securityStateFileName = "security-baseline.json"
	// securityStateSchemaVersion versions the persisted schema; any other version is
	// ignored (fresh silent baseline) instead of being misread.
	securityStateSchemaVersion = 1
	// maxSecurityStateBytes caps the state file on load and on write.
	maxSecurityStateBytes = 256 * 1024
	// maxSecurityStatePortKeys caps persisted listening-socket keys.
	maxSecurityStatePortKeys = 4096
	// maxSecurityStatePortKeyChars bounds one persisted socket key.
	maxSecurityStatePortKeyChars = 160
	// maxSecurityStateFIMEntries caps persisted FIM entries (collectors allow 20 paths).
	maxSecurityStateFIMEntries = 64
)

// securityBaselineState is the persisted JSON shape. A nil section means "no baseline
// established yet" (absent in the file); a non-nil but empty section is an established
// empty baseline, so first-run silence is distinguishable from a real empty baseline.
type securityBaselineState struct {
	SchemaVersion int               `json:"schemaVersion"`
	PortDrift     []string          `json:"portDrift,omitempty"`
	FIM           map[string]string `json:"fim,omitempty"`
	UpdatedAt     string            `json:"updatedAt,omitempty"`
}

var securityStateHashPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

type securityStateStore struct {
	path     string
	disabled bool
	now      func() time.Time

	mu     sync.Mutex
	loaded bool
	state  securityBaselineState
}

// openSecurityStateStore returns a store for path; "" or "none" disables persistence
// (collectors keep working with in-memory baselines only).
func openSecurityStateStore(path string) *securityStateStore {
	p := strings.TrimSpace(path)
	if p == "" || strings.EqualFold(p, "none") {
		return &securityStateStore{disabled: true, now: time.Now}
	}
	return &securityStateStore{path: p, now: time.Now}
}

// loadLocked reads and validates the state file exactly once. Missing, symlinked,
// non-regular, oversized, corrupt or wrong-version files log a warning and leave a
// zero state, which the collectors treat as "no baseline" (silent first scan).
func (s *securityStateStore) loadLocked() {
	if s.loaded {
		return
	}
	s.loaded = true
	if s.disabled {
		return
	}
	fi, err := os.Lstat(s.path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("security baseline state: cannot stat %s: %v; starting with a fresh baseline", s.path, err)
		}
		return
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		log.Printf("security baseline state: refusing symlink %s; starting with a fresh baseline", s.path)
		return
	}
	if !fi.Mode().IsRegular() {
		log.Printf("security baseline state: %s is not a regular file; starting with a fresh baseline", s.path)
		return
	}
	if fi.Size() > maxSecurityStateBytes {
		log.Printf("security baseline state: %s exceeds %d bytes; starting with a fresh baseline", s.path, maxSecurityStateBytes)
		return
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		log.Printf("security baseline state: cannot read %s: %v; starting with a fresh baseline", s.path, err)
		return
	}
	if len(data) > maxSecurityStateBytes {
		log.Printf("security baseline state: %s grew past %d bytes; starting with a fresh baseline", s.path, maxSecurityStateBytes)
		return
	}
	var st securityBaselineState
	if err := json.Unmarshal(data, &st); err != nil {
		log.Printf("security baseline state: corrupt JSON in %s: %v; starting with a fresh baseline", s.path, err)
		return
	}
	if st.SchemaVersion != securityStateSchemaVersion {
		log.Printf("security baseline state: unsupported schema version %d in %s; starting with a fresh baseline", st.SchemaVersion, s.path)
		return
	}
	s.state = sanitizeSecurityBaselineState(st)
}

// sanitizeSecurityBaselineState drops out-of-bounds entries from a loaded state so a
// hand-edited file can never grow the in-memory baseline without limit.
func sanitizeSecurityBaselineState(st securityBaselineState) securityBaselineState {
	out := securityBaselineState{SchemaVersion: st.SchemaVersion, UpdatedAt: st.UpdatedAt}
	if st.PortDrift != nil {
		keys := make([]string, 0, len(st.PortDrift))
		for _, k := range st.PortDrift {
			if len(k) == 0 || len(k) > maxSecurityStatePortKeyChars || strings.ContainsAny(k, "\r\n\t") {
				continue
			}
			keys = append(keys, k)
			if len(keys) >= maxSecurityStatePortKeys {
				break
			}
		}
		out.PortDrift = keys
	}
	if st.FIM != nil {
		m := map[string]string{}
		for p, h := range st.FIM {
			if len(m) >= maxSecurityStateFIMEntries {
				break
			}
			if !filepath.IsAbs(p) || len(p) > maxSecurityDetailValChars || !securityStateHashPattern.MatchString(h) {
				continue
			}
			m[p] = h
		}
		out.FIM = m
	}
	return out
}

// portDriftBaseline returns the persisted listening-socket keys and whether a port
// drift baseline was ever established.
func (s *securityStateStore) portDriftBaseline() ([]string, bool) {
	if s == nil {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	if s.state.PortDrift == nil {
		return nil, false
	}
	return append([]string(nil), s.state.PortDrift...), true
}

// fimBaseline returns the persisted path -> SHA-256 map and whether a FIM baseline was
// ever established.
func (s *securityStateStore) fimBaseline() (map[string]string, bool) {
	if s == nil {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	if s.state.FIM == nil {
		return nil, false
	}
	m := make(map[string]string, len(s.state.FIM))
	for p, h := range s.state.FIM {
		m[p] = h
	}
	return m, true
}

// savePortDrift replaces the persisted port-drift baseline and rewrites the state
// file. The in-memory state changes only when the write succeeds, so a refused or
// failed persist can never fabricate a baseline the collectors would diff against.
func (s *securityStateStore) savePortDrift(keys []string) error {
	if s == nil || s.disabled {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	cp := make([]string, 0, len(keys))
	for _, k := range keys {
		if len(k) == 0 || len(k) > maxSecurityStatePortKeyChars {
			continue
		}
		cp = append(cp, k)
		if len(cp) >= maxSecurityStatePortKeys {
			break
		}
	}
	next := s.state
	next.PortDrift = cp
	return s.commitLocked(next)
}

// saveFIM replaces the persisted FIM baseline and rewrites the state file. Like
// savePortDrift, the in-memory state changes only when the write succeeds.
func (s *securityStateStore) saveFIM(baseline map[string]string) error {
	if s == nil || s.disabled {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	m := make(map[string]string, len(baseline))
	for p, h := range baseline {
		if len(m) >= maxSecurityStateFIMEntries {
			break
		}
		if !securityStateHashPattern.MatchString(h) {
			continue
		}
		m[p] = h
	}
	next := s.state
	next.FIM = m
	return s.commitLocked(next)
}

// commitLocked writes the candidate state atomically and, only on success, makes it
// the live state.
func (s *securityStateStore) commitLocked(next securityBaselineState) error {
	next.SchemaVersion = securityStateSchemaVersion
	next.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	if err := s.writeStateLocked(next); err != nil {
		return err
	}
	s.state = next
	return nil
}

// writeStateLocked atomically writes the given state (temp file in the same directory
// + 0600 + fsync + rename + dir fsync). Symlinks and non-regular targets are refused.
func (s *securityStateStore) writeStateLocked(st securityBaselineState) error {
	if s.disabled {
		return nil
	}
	if fi, err := os.Lstat(s.path); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("security baseline state: refusing to write through symlink %s", s.path)
		}
		if !fi.Mode().IsRegular() {
			return fmt.Errorf("security baseline state: %s is not a regular file", s.path)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if len(data) > maxSecurityStateBytes {
		return fmt.Errorf("security baseline state: refusing to write %d bytes (cap %d)", len(data), maxSecurityStateBytes)
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".security-baseline-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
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
	if err := os.Rename(tmp, s.path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
