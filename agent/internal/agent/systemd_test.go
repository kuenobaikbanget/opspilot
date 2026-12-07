package agent

import (
	"io"
	"strings"
	"testing"
)

func TestSystemdState(t *testing.T) {
	for _, tc := range []struct{ name, properties, state string }{
		{"running", "LoadState=loaded\nActiveState=active\n", "running"},
		{"stopped", "ActiveState=inactive\nLoadState=loaded\n", "stopped"},
		{"failed", "LoadState=loaded\nActiveState=failed\n", "failed"},
		{"transition", "LoadState=loaded\nActiveState=activating\n", "unknown"},
		{"deactivating", "LoadState=loaded\nActiveState=deactivating\n", "unknown"},
		{"maintenance", "LoadState=loaded\nActiveState=maintenance\n", "unknown"},
		{"missing", "LoadState=not-found\nActiveState=inactive\n", ""},
		{"masked", "LoadState=masked\nActiveState=inactive\n", ""},
		{"truncated", "ActiveState=inactive\n", ""},
		{"duplicate", "LoadState=loaded\nActiveState=inactive\nActiveState=active\n", ""},
		{"unrecognized", "LoadState=loaded\nActiveState=unexpected\n", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state, err := parseSystemdState(tc.properties)
			if state != tc.state || (err != nil) != (tc.state == "") {
				t.Fatalf("got state=%q err=%v; want state=%q", state, err, tc.state)
			}
		})
	}
}

func TestSystemdCollectorSkipsDisabledAndInvalidConfiguration(t *testing.T) {
	for _, unit := range []string{"", "--all.service", "*.service", "nginx", "a.service,b.service", "a.service\n", "/tmp/a.service", strings.Repeat("a", 73) + ".service"} {
		t.Run(unit, func(t *testing.T) {
			r := collectSystemd(unit, collectorResult{ok: true, entries: []workloadEntry{{Name: "other.service", Runtime: "systemd", State: "running"}}})
			want := "unavailable"
			if unit == "" {
				want = "disabled"
			}
			if r.Status != want || r.State != "" || r.Unit != "" {
				t.Fatalf("collector reported a measurement or echoed unsafe configuration: %+v", r)
			}
		})
	}
}

func TestSystemdCollectorErrorsAreNotStates(t *testing.T) {
	unit := "opspilot-fixture@one.service"
	for _, tc := range []struct {
		want string
		inv  collectorResult
	}{
		{"unsupported", collectorResult{unsupported: true, reason: "systemd_manager_missing"}},
		{"unavailable", collectorResult{reason: "command_failed"}},
	} {
		t.Run(tc.want, func(t *testing.T) {
			r := collectSystemd(unit, tc.inv)
			if r.Status != tc.want || r.State != "" || r.Unit != unit {
				t.Fatalf("got %+v; want status %s without a measurement", r, tc.want)
			}
		})
	}
}

func TestSystemdStatusUsesInventoryRow(t *testing.T) {
	unit := "nginx.service"
	r := collectSystemd(unit, collectorResult{ok: true, entries: []workloadEntry{
		{Name: "other.service", Runtime: "systemd", State: "stopped"},
		{Name: unit, Runtime: "systemd", State: "running"},
	}})
	if r.Type != "systemd_status" || r.Status != "observed" || r.Unit != unit || r.State != "running" {
		t.Fatalf("opted-in unit must be that inventory row: %+v", r)
	}
	missing := collectSystemd(unit, collectorResult{ok: true})
	if missing.Status != "unavailable" || missing.State != "" || missing.Unit != unit {
		t.Fatalf("unit absent from inventory is unavailable: %+v", missing)
	}
}

func TestBoundedOutputLimit(t *testing.T) {
	var out boundedOutput
	out.cap = 1024
	if _, err := io.Copy(&out, strings.NewReader(strings.Repeat("x", 1024))); err != nil {
		t.Fatal(err)
	}
	if n, err := io.Copy(&out, strings.NewReader("x")); err == nil || n != 0 {
		t.Fatalf("accepted data above the output cap: n=%d err=%v", n, err)
	}
}
