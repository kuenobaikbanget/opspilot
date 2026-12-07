package agent

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

const systemdInterval = 15 * time.Second

var systemdUnitName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.@-]{0,71}\.service$`)

type systemdReport struct {
	Type       string `json:"type"`
	Version    int    `json:"version"`
	ObservedAt string `json:"observedAt"`
	Status     string `json:"status"`
	Unit       string `json:"unit,omitempty"`
	State      string `json:"state,omitempty"`
}

// collectSystemd builds the systemd_status frame using the shared inventory snapshot
// as a fast-path, falling back to `systemctl show` for the single opted-in unit when
// the unit is absent from inventory (e.g., >64 units, >32 KiB output cap, or inactive/disabled)
// or when inventory collection failed.
func collectSystemd(ctx context.Context, unit string, inv collectorResult, booted bool, query commandQuery) systemdReport {
	r := systemdReport{Type: "systemd_status", Version: 1, Status: "disabled"}
	switch {
	case unit == "": // Local operator has not opted in.
	case !systemdUnitName.MatchString(unit):
		r.Status = "unavailable"
	case inv.unsupported || !booted:
		r.Unit = unit
		r.Status = "unsupported"
	default:
		r.Unit = unit
		r.Status = "unavailable"
		if inv.ok {
			for _, entry := range inv.entries {
				if entry.Name == unit {
					r.Status = "observed"
					r.State = entry.State
					r.ObservedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
					return r
				}
			}
		}
		if query != nil {
			stdout, _, err := query(ctx, "/usr/bin/systemctl", "--system", "--no-pager", "--no-ask-password",
				"show", "--property=LoadState,ActiveState", "--", unit)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) || errors.Is(err, exec.ErrNotFound) {
					r.Status = "unsupported"
				}
			} else if state, parseErr := parseSystemdState(stdout); parseErr == nil {
				r.Status = "observed"
				r.State = state
			}
		}
	}
	r.ObservedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	return r
}

// systemdPoller runs list-units at most once per cache window. systemd_status and
// workload inventory share it so the host is not polled by two systemctl executors.
type systemdPoller struct {
	mu     sync.Mutex
	at     time.Time
	ttl    time.Duration
	key    string
	stdout string
	stderr string
	err    error
	valid  bool
}

func newSystemdPoller(ttl time.Duration) *systemdPoller {
	if ttl <= 0 {
		ttl = time.Second
	}
	return &systemdPoller{ttl: ttl}
}

func (p *systemdPoller) command(ctx context.Context, args ...string) (string, string, error) {
	key := strings.Join(args, "\x00")
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.valid && p.key == key && time.Since(p.at) < p.ttl {
		return p.stdout, p.stderr, p.err
	}
	stdout, stderr, err := runBoundedCommand(ctx, args...)
	p.key, p.stdout, p.stderr, p.err = key, stdout, stderr, err
	p.at = time.Now()
	p.valid = true
	return stdout, stderr, err
}

func parseSystemdState(output string) (string, error) {
	var load, active string
	// Require exactly one nonempty value for each property. A successful command
	// alone is insufficient: a nonexistent unit can print ActiveState=inactive.
	for _, line := range strings.Split(strings.TrimSuffix(output, "\n"), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if ok && value != "" {
			switch {
			case key == "LoadState" && load == "":
				load = value
				continue
			case key == "ActiveState" && active == "":
				active = value
				continue
			}
		}
		return "", errors.New("invalid systemctl properties")
	}
	return unitState(load, active)
}

// unitState is the only systemd state map. LoadState must be loaded. Transitional
// active states are unknown; anything else is not a measurement.
func unitState(load, active string) (string, error) {
	if load != "loaded" {
		return "", errors.New("systemd unit state unavailable")
	}
	switch active {
	case "active", "reloading", "refreshing":
		return "running", nil
	case "inactive":
		return "stopped", nil
	case "failed":
		return "failed", nil
	case "activating", "deactivating", "maintenance":
		return "unknown", nil
	default:
		return "", errors.New("systemd unit state unavailable")
	}
}
