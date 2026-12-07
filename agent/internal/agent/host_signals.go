package agent

import (
	"encoding/json"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxHostSignalMounts     = 16
	maxHostSignalIfaces     = 16
	maxHostSignalIdentity   = 128
	maxHostSignalMountpoint = 256
	maxHostSignalFstype     = 64
	maxHostSignalIfaceName  = 15
	maxHostSignalLines      = 256
	maxOSReleaseBytes       = 4 * 1024
	maxProcReadBytes        = 64 * 1024
	maxJSONInteger          = uint64(1<<53 - 1)
)

// maxHostSignalsBytes is the encoded frame cap. Tests shrink it to force output_overflow.
var maxHostSignalsBytes = 16 * 1024

var skippedFilesystem = map[string]struct{}{
	"proc": {}, "sysfs": {}, "devtmpfs": {}, "devpts": {}, "cgroup": {}, "cgroup2": {},
	"overlay": {}, "squashfs": {}, "autofs": {}, "bpf": {}, "tracefs": {}, "securityfs": {},
	"pstore": {}, "mqueue": {}, "hugetlbfs": {}, "debugfs": {}, "configfs": {}, "fusectl": {},
	"ramfs": {},
}

type hostLoad struct {
	Load1  float64 `json:"load1"`
	Load5  float64 `json:"load5"`
	Load15 float64 `json:"load15"`
}

type hostOS struct {
	Sysname *string `json:"sysname"`
	Release *string `json:"release"`
	Machine *string `json:"machine"`
	Distro  *string `json:"distro"`
}

type hostMount struct {
	Mountpoint  string   `json:"mountpoint"`
	FSType      string   `json:"fstype"`
	TotalBytes  uint64   `json:"totalBytes"`
	UsedBytes   uint64   `json:"usedBytes"`
	UsedPercent *float64 `json:"usedPercent"`
}

type hostIface struct {
	Name          string   `json:"name"`
	RxBytes       uint64   `json:"rxBytes"`
	TxBytes       uint64   `json:"txBytes"`
	RxBytesPerSec *float64 `json:"rxBytesPerSec"`
	TxBytesPerSec *float64 `json:"txBytesPerSec"`
	RateStatus    string   `json:"rateStatus"`
}

type hostSignalsOK struct {
	Type       string      `json:"type"`
	Version    int         `json:"version"`
	ObservedAt string      `json:"observedAt"`
	Status     string      `json:"status"`
	Load       *hostLoad   `json:"load"`
	OS         *hostOS     `json:"os"`
	Mounts     []hostMount `json:"mounts"`
	Interfaces []hostIface `json:"interfaces"`
}

type hostSignalsUnavailable struct {
	Type       string `json:"type"`
	Version    int    `json:"version"`
	ObservedAt string `json:"observedAt"`
	Status     string `json:"status"`
	Reason     string `json:"reason"`
}

type ifaceCounters struct {
	rx uint64
	tx uint64
}

// hostSignalCollector reads fixed local paths. Rates compare adjacent samples on this connection.
type hostSignalCollector struct {
	procRoot      string
	osReleasePath string
	interval      time.Duration
	statfs        func(path string) (total, used uint64, ok bool)
	uname         func() (sysname, release, machine string, ok bool)
	now           func() time.Time

	mu         sync.Mutex
	haveSample bool
	sampledAt  time.Time
	prev       map[string]ifaceCounters
}

func newHostSignalCollector(procRoot string, interval time.Duration) *hostSignalCollector {
	return &hostSignalCollector{
		procRoot:      procRoot,
		osReleasePath: "/etc/os-release",
		interval:      interval,
		statfs:        statfsBytes,
		uname:         readUname,
		now:           time.Now,
		prev:          map[string]ifaceCounters{},
	}
}

func (c *hostSignalCollector) collect() any {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now().UTC()
	observed := now.Format("2006-01-02T15:04:05.000Z")
	load, loadOK := readLoadavg(filepath.Join(c.procRoot, "loadavg"))
	osInfo, osOK := c.readOS()
	mounts, mountsOK := c.readMounts()
	ifaces, ifacesOK := c.readInterfaces(now)
	if !loadOK && !osOK && !mountsOK && !ifacesOK {
		return hostSignalsUnavailable{Type: "host_signals", Version: 1, ObservedAt: observed, Status: "unavailable", Reason: "probe_failed"}
	}
	frame := hostSignalsOK{
		Type: "host_signals", Version: 1, ObservedAt: observed, Status: "ok",
		Load: load, OS: osInfo, Mounts: mounts, Interfaces: ifaces,
	}
	raw, err := json.Marshal(frame)
	if err != nil || len(raw) > maxHostSignalsBytes {
		return hostSignalsUnavailable{Type: "host_signals", Version: 1, ObservedAt: observed, Status: "unavailable", Reason: "output_overflow"}
	}
	return frame
}

func readLoadavg(path string) (*hostLoad, bool) {
	data, truncated, err := readCapped(path, 256)
	if err != nil || truncated {
		return nil, false
	}
	fields := strings.Fields(string(data))
	if len(fields) < 3 {
		return nil, false
	}
	var loads [3]float64
	for i := 0; i < 3; i++ {
		value, err := strconv.ParseFloat(fields[i], 64)
		if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
			return nil, false
		}
		loads[i] = value
	}
	return &hostLoad{Load1: loads[0], Load5: loads[1], Load15: loads[2]}, true
}

func (c *hostSignalCollector) readOS() (*hostOS, bool) {
	osInfo := &hostOS{}
	measured := false
	if sysname, release, machine, ok := c.uname(); ok {
		if value, ok := cleanIdentity(sysname, maxHostSignalIdentity); ok {
			osInfo.Sysname = &value
			measured = true
		}
		if value, ok := cleanIdentity(release, maxHostSignalIdentity); ok {
			osInfo.Release = &value
			measured = true
		}
		if value, ok := cleanIdentity(machine, maxHostSignalIdentity); ok {
			osInfo.Machine = &value
			measured = true
		}
	}
	if osInfo.Release == nil {
		if release, ok := readOSReleaseFile(filepath.Join(c.procRoot, "sys", "kernel", "osrelease")); ok {
			if value, ok := cleanIdentity(release, maxHostSignalIdentity); ok {
				osInfo.Release = &value
				measured = true
			}
		}
	}
	if distro, ok := readDistro(c.osReleasePath); ok {
		if value, ok := cleanIdentity(distro, maxHostSignalIdentity); ok {
			osInfo.Distro = &value
			measured = true
		}
	}
	if !measured {
		return nil, false
	}
	return osInfo, true
}

func readUname() (string, string, string, bool) {
	var u syscall.Utsname
	if syscall.Uname(&u) != nil {
		return "", "", "", false
	}
	return utsString(u.Sysname), utsString(u.Release), utsString(u.Machine), true
}

func utsString(field [65]int8) string {
	buf := make([]byte, 0, len(field))
	for _, c := range field {
		if c == 0 {
			break
		}
		buf = append(buf, byte(c))
	}
	return string(buf)
}

func readOSReleaseFile(path string) (string, bool) {
	data, truncated, err := readCapped(path, 256)
	if err != nil || truncated {
		return "", false
	}
	text := strings.TrimSpace(string(data))
	if text == "" || strings.ContainsAny(text, "\n") {
		return "", false
	}
	return text, true
}

func readDistro(path string) (string, bool) {
	data, truncated, err := readCapped(path, maxOSReleaseBytes)
	if err != nil {
		return "", false
	}
	text := string(data)
	if truncated {
		if i := strings.LastIndex(text, "\n"); i >= 0 {
			text = text[:i]
		} else {
			return "", false
		}
	}
	var name, pretty string
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		value = unquoteOSRelease(value)
		switch strings.TrimSpace(key) {
		case "PRETTY_NAME":
			pretty = value
		case "NAME":
			name = value
		}
	}
	if pretty != "" {
		return pretty, true
	}
	if name != "" {
		return name, true
	}
	return "", false
}

func unquoteOSRelease(value string) string {
	value = strings.TrimSpace(value)
	if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
		value = value[1 : len(value)-1]
		value = strings.ReplaceAll(value, `\"`, `"`)
		value = strings.ReplaceAll(value, `\\`, `\`)
		value = strings.TrimSpace(value)
	}
	return value
}

func (c *hostSignalCollector) readMounts() ([]hostMount, bool) {
	data, truncated, err := readCapped(filepath.Join(c.procRoot, "self", "mounts"), maxProcReadBytes)
	if err != nil {
		return nil, false
	}
	text := string(data)
	if truncated {
		if i := strings.LastIndex(text, "\n"); i >= 0 {
			text = text[:i]
		} else {
			text = ""
		}
	}
	mounts := make([]hostMount, 0)
	seen := map[string]struct{}{}
	lines := 0
	for _, line := range strings.Split(text, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		lines++
		if lines > maxHostSignalLines || len(mounts) >= maxHostSignalMounts {
			break
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		mountpoint := unescapeMount(fields[1])
		fstype := unescapeMount(fields[2])
		if _, skip := skippedFilesystem[fstype]; skip {
			continue
		}
		if _, dup := seen[mountpoint]; dup {
			continue
		}
		point, okPoint := cleanIdentity(mountpoint, maxHostSignalMountpoint)
		kind, okKind := cleanIdentity(fstype, maxHostSignalFstype)
		if !okPoint || !okKind || !strings.HasPrefix(point, "/") {
			continue
		}
		total, used, ok := c.statfs(point)
		if !ok {
			continue
		}
		seen[point] = struct{}{}
		mounts = append(mounts, hostMount{
			Mountpoint: point, FSType: kind, TotalBytes: total, UsedBytes: used, UsedPercent: usedPercent(total, used),
		})
	}
	return mounts, true
}

func usedPercent(total, used uint64) *float64 {
	if total == 0 {
		return nil
	}
	pct := 100 * float64(used) / float64(total)
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	pct = math.Round(pct*1000) / 1000
	return &pct
}

func statfsBytes(path string) (uint64, uint64, bool) {
	var s syscall.Statfs_t
	if syscall.Statfs(path, &s) != nil {
		return 0, 0, false
	}
	if s.Blocks == 0 {
		return 0, 0, true
	}
	if s.Bsize <= 0 || s.Bavail > s.Blocks {
		return 0, 0, false
	}
	bsize := uint64(s.Bsize)
	total, okTotal := mulBytes(s.Blocks, bsize)
	used, okUsed := mulBytes(s.Blocks-s.Bavail, bsize)
	if !okTotal || !okUsed || total > maxJSONInteger || used > maxJSONInteger || used > total {
		return 0, 0, false
	}
	return total, used, true
}

func mulBytes(count, size uint64) (uint64, bool) {
	if count != 0 && size > ^uint64(0)/count {
		return 0, false
	}
	return count * size, true
}

func (c *hostSignalCollector) readInterfaces(now time.Time) ([]hostIface, bool) {
	data, truncated, err := readCapped(filepath.Join(c.procRoot, "net", "dev"), maxProcReadBytes)
	if err != nil {
		return nil, false
	}
	text := string(data)
	if truncated {
		if i := strings.LastIndex(text, "\n"); i >= 0 {
			text = text[:i]
		} else {
			text = ""
		}
	}
	type reading struct {
		name string
		rx   uint64
		tx   uint64
	}
	readings := make([]reading, 0)
	seen := map[string]struct{}{}
	lines := 0
	for _, line := range strings.Split(text, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		lines++
		if lines > maxHostSignalLines || len(readings) >= maxHostSignalIfaces {
			break
		}
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		if name == "lo" || !validIfaceName(name) {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		fields := strings.Fields(parts[1])
		if len(fields) < 9 {
			continue
		}
		rx, errRx := strconv.ParseUint(fields[0], 10, 64)
		tx, errTx := strconv.ParseUint(fields[8], 10, 64)
		if errRx != nil || errTx != nil || rx > maxJSONInteger || tx > maxJSONInteger {
			continue
		}
		seen[name] = struct{}{}
		readings = append(readings, reading{name: name, rx: rx, tx: tx})
	}
	gap := !c.haveSample || now.Sub(c.sampledAt) > 2*c.interval
	dt := now.Sub(c.sampledAt).Seconds()
	out := make([]hostIface, 0, len(readings))
	next := map[string]ifaceCounters{}
	for _, item := range readings {
		iface := hostIface{Name: item.name, RxBytes: item.rx, TxBytes: item.tx, RateStatus: "unavailable"}
		prev, ok := c.prev[item.name]
		if !gap && ok && dt > 0 && item.rx >= prev.rx && item.tx >= prev.tx {
			rxRate := float64(item.rx-prev.rx) / dt
			txRate := float64(item.tx-prev.tx) / dt
			if !math.IsNaN(rxRate) && !math.IsInf(rxRate, 0) && !math.IsNaN(txRate) && !math.IsInf(txRate, 0) {
				iface.RxBytesPerSec = &rxRate
				iface.TxBytesPerSec = &txRate
				iface.RateStatus = "ok"
			}
		}
		out = append(out, iface)
		next[item.name] = ifaceCounters{rx: item.rx, tx: item.tx}
	}
	c.prev = next
	c.sampledAt = now
	c.haveSample = true
	return out, true
}

func validIfaceName(name string) bool {
	if name == "" || len(name) > maxHostSignalIfaceName {
		return false
	}
	for _, r := range name {
		if r <= 0x20 || r >= 0x7f {
			return false
		}
	}
	return true
}

func cleanIdentity(value string, max int) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" || len([]rune(value)) > max {
		return "", false
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return "", false
		}
	}
	return value, true
}

func unescapeMount(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] == '\\' && i+3 < len(value) && isOctal(value[i+1]) && isOctal(value[i+2]) && isOctal(value[i+3]) {
			n := (value[i+1]-'0')*64 + (value[i+2]-'0')*8 + (value[i+3] - '0')
			b.WriteByte(n)
			i += 3
			continue
		}
		b.WriteByte(value[i])
	}
	return b.String()
}

func isOctal(c byte) bool {
	return c >= '0' && c <= '7'
}

func readCapped(path string, max int) ([]byte, bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, int64(max+1)))
	if err != nil {
		return nil, false, err
	}
	if len(buf) > max {
		return buf[:max], true, nil
	}
	return buf, false, nil
}
