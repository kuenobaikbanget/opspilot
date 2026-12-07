package agent

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"reflect"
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
	called := false
	query := func(context.Context, ...string) (string, string, error) {
		called = true
		return "LoadState=loaded\nActiveState=active\n", "", nil
	}
	for _, unit := range []string{"", "--all.service", "*.service", "nginx", "a.service,b.service", "a.service\n", "/tmp/a.service", strings.Repeat("a", 73) + ".service"} {
		t.Run(unit, func(t *testing.T) {
			r := collectSystemd(context.Background(), unit, collectorResult{ok: true, entries: []workloadEntry{{Name: "other.service", Runtime: "systemd", State: "running"}}}, true, query)
			want := "unavailable"
			if unit == "" {
				want = "disabled"
			}
			if r.Status != want || r.State != "" || r.Unit != "" || called {
				t.Fatalf("collector reported a measurement, echoed unsafe configuration, or invoked query: %+v called=%v", r, called)
			}
		})
	}
}

func TestSystemdCollectorErrorsAreNotStates(t *testing.T) {
	unit := "opspilot-fixture@one.service"
	for _, tc := range []struct {
		name   string
		want   string
		booted bool
		inv    collectorResult
		query  commandQuery
	}{
		{"unbooted", "unsupported", false, collectorResult{unsupported: true, reason: "systemd_manager_missing"}, nil},
		{"not-booted-zero-inv", "unsupported", false, collectorResult{}, func(context.Context, ...string) (string, string, error) {
			t.Fatal("fallback query must not run when systemd manager is not booted")
			return "", "", nil
		}},
		{"systemctl-missing", "unsupported", true, collectorResult{reason: "command_failed"}, staticQuery("", "", os.ErrNotExist)},
		{"systemctl-exec-missing", "unsupported", true, collectorResult{reason: "command_failed"}, staticQuery("", "", exec.ErrNotFound)},
		{"command-failed", "unavailable", true, collectorResult{reason: "command_failed"}, staticQuery("", "permission denied", errors.New("exit status 1"))},
		{"not-found", "unavailable", true, collectorResult{ok: true}, staticQuery("LoadState=not-found\nActiveState=inactive\n", "", nil)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := collectSystemd(context.Background(), unit, tc.inv, tc.booted, tc.query)
			if r.Status != tc.want || r.State != "" || r.Unit != unit {
				t.Fatalf("got %+v; want status %s without a measurement", r, tc.want)
			}
		})
	}
}

func TestSystemdStatusUsesInventoryFastPathAndFallsBackToShow(t *testing.T) {
	unit := "nginx.service"
	r := collectSystemd(context.Background(), unit, collectorResult{ok: true, entries: []workloadEntry{
		{Name: "other.service", Runtime: "systemd", State: "stopped"},
		{Name: unit, Runtime: "systemd", State: "running"},
	}}, true, func(context.Context, ...string) (string, string, error) {
		t.Fatal("fallback systemctl show must not run when unit is present in inventory")
		return "", "", nil
	})
	if r.Type != "systemd_status" || r.Status != "observed" || r.Unit != unit || r.State != "running" {
		t.Fatalf("opted-in unit must be that inventory row: %+v", r)
	}

	// Unit omitted from inventory (e.g. >64 entries, >32 KiB output cap, or inactive/disabled) falls back to systemctl show.
	for _, tc := range []struct {
		name string
		inv  collectorResult
	}{
		{"absent-from-ok-inventory", collectorResult{ok: true, entries: []workloadEntry{{Name: "other.service", Runtime: "systemd", State: "running"}}}},
		{"inventory-failed-output-cap", collectorResult{ok: false, reason: "command_failed"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gotArgs []string
			fallback := collectSystemd(context.Background(), unit, tc.inv, true, func(_ context.Context, args ...string) (string, string, error) {
				gotArgs = args
				return "LoadState=loaded\nActiveState=inactive\n", "", nil
			})
			wantArgs := []string{"/usr/bin/systemctl", "--system", "--no-pager", "--no-ask-password", "show", "--property=LoadState,ActiveState", "--", unit}
			if !reflect.DeepEqual(gotArgs, wantArgs) {
				t.Fatalf("unexpected fallback command args: got %v want %v", gotArgs, wantArgs)
			}
			if fallback.Status != "observed" || fallback.State != "stopped" || fallback.Unit != unit {
				t.Fatalf("fallback must observe unit via systemctl show: %+v", fallback)
			}
		})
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
