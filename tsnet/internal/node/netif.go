package node

import (
	"encoding/json"
	"net"
	"strings"

	"tailscale.com/net/netmon"
)

// AndroidInterfaceSnapshot mirrors the network interface data collected from
// Android's ConnectivityManager and java.net.NetworkInterface.
type AndroidInterfaceSnapshot struct {
	Name         string   `json:"name"`
	Index        int      `json:"index"`
	MTU          int      `json:"mtu"`
	Up           bool     `json:"up"`
	Loopback     bool     `json:"loopback"`
	PointToPoint bool     `json:"pointToPoint"`
	Multicast    bool     `json:"multicast"`
	Addrs        []string `json:"addrs"`
}

// ParseAndroidInterfacesJSON converts a JSON array of AndroidInterfaceSnapshot
// objects into Tailscale netmon.Interface values with non-nil AltAddrs so
// netmon never falls back to Go's SELinux-blocked netlink net.Interfaces().
func ParseAndroidInterfacesJSON(raw string) ([]netmon.Interface, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return []netmon.Interface{}, nil
	}
	var entries []AndroidInterfaceSnapshot
	if err := json.Unmarshal([]byte(trimmed), &entries); err != nil {
		return nil, err
	}
	out := make([]netmon.Interface, 0, len(entries))
	for i, entry := range entries {
		name := strings.TrimSpace(entry.Name)
		if name == "" {
			continue
		}
		var flags net.Flags
		if entry.Up {
			flags |= net.FlagUp | net.FlagRunning
		}
		if entry.Loopback {
			flags |= net.FlagLoopback
		}
		if entry.PointToPoint {
			flags |= net.FlagPointToPoint
		}
		if entry.Multicast {
			flags |= net.FlagMulticast
		}
		if !entry.Loopback && !entry.PointToPoint {
			flags |= net.FlagBroadcast
		}
		idx := entry.Index
		if idx <= 0 {
			idx = i + 1
		}
		mtu := entry.MTU
		if mtu <= 0 {
			mtu = 1500
		}
		altAddrs := make([]net.Addr, 0, len(entry.Addrs))
		for _, cidr := range entry.Addrs {
			cidr = strings.TrimSpace(cidr)
			if cidr == "" {
				continue
			}
			// Strip optional IPv6 zone suffix before prefix length (e.g. "fe80::1%wlan0/64").
			if pct := strings.IndexByte(cidr, '%'); pct >= 0 {
				if slash := strings.IndexByte(cidr[pct:], '/'); slash >= 0 {
					cidr = cidr[:pct] + cidr[pct+slash:]
				} else {
					cidr = cidr[:pct]
				}
			}
			ip, ipNet, err := net.ParseCIDR(cidr)
			if err != nil {
				continue
			}
			altAddrs = append(altAddrs, &net.IPNet{
				IP:   ip,
				Mask: ipNet.Mask,
			})
		}
		out = append(out, netmon.Interface{
			Interface: &net.Interface{
				Index: idx,
				MTU:   mtu,
				Name:  name,
				Flags: flags,
			},
			AltAddrs: altAddrs,
		})
	}
	return out, nil
}
