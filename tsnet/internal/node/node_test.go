package node

import (
	"testing"
)

func TestValidationHelpers(t *testing.T) {
	if !isLoopbackTarget("127.0.0.1:44321") {
		t.Fatal("expected 127.0.0.1 target to be accepted")
	}
	for _, bad := range []string{"0.0.0.0:443", "192.168.1.2:443", "localhost:443", "127.0.0.1"} {
		if isLoopbackTarget(bad) {
			t.Fatalf("expected %q to be rejected as non-loopback target", bad)
		}
	}

	for _, okIP := range []string{"100.64.0.1", "100.127.255.254", "192.168.1.10", "10.0.0.5", "172.16.0.1"} {
		if !isAllowedRemoteIP(okIP) {
			t.Fatalf("expected %q to be allowed", okIP)
		}
	}
	for _, badIP := range []string{"8.8.8.8", "100.128.0.1", "127.0.0.1", "0.0.0.0", "example.com"} {
		if isAllowedRemoteIP(badIP) {
			t.Fatalf("expected %q to be rejected", badIP)
		}
	}
}

func TestPinnedRequestInputGuards(t *testing.T) {
	m := NewManager()
	if res := m.PinnedHTTPSRequest("8.8.8.8:443", "/room?after=0", "0000", "tok", "", 1000); res.Code != "network" {
		t.Fatalf("expected public IP rejected with network code, got %+v", res)
	}
	if res := m.PinnedHTTPSRequest("100.88.1.2:443", "room", "0000", "tok", "", 1000); res.Code != "network" {
		t.Fatalf("expected relative path rejected, got %+v", res)
	}
	if res := m.PinnedHTTPSRequest("100.88.1.2:443", "/room?after=0", "not-hex", "tok", "", 1000); res.Code != "tls" {
		t.Fatalf("expected bad pin rejected with tls code, got %+v", res)
	}
	validPin := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if res := m.PinnedHTTPSRequest("100.88.1.2:443", "/room?after=0", validPin, "tok", "", 1000); res.Code != "network" {
		t.Fatalf("expected disconnected tailnet rejected cleanly, got %+v", res)
	}
}

func TestStartRecordsErrorStatus(t *testing.T) {
	m := NewManager()
	if err := m.Start("", "host", "", nil); err == nil {
		t.Fatal("expected error when stateDir is empty")
	}
	st := m.Status()
	if st.State != "error" || st.Error == "" {
		t.Fatalf("expected error status persisted after failed Start, got %+v", st)
	}
}

func TestParseAndroidInterfacesJSON(t *testing.T) {
	raw := `[
		{"name":"wlan0","index":12,"mtu":1500,"up":true,"loopback":false,"pointToPoint":false,"multicast":true,"addrs":["192.168.1.25/24","fe80::1%wlan0/64"]},
		{"name":"lo","index":1,"mtu":65536,"up":true,"loopback":true,"pointToPoint":false,"multicast":false,"addrs":["127.0.0.1/8"]},
		{"name":"empty0","index":0,"mtu":0,"up":false,"addrs":[]}
	]`
	ifs, err := ParseAndroidInterfacesJSON(raw)
	if err != nil {
		t.Fatalf("ParseAndroidInterfacesJSON failed: %v", err)
	}
	if len(ifs) != 3 {
		t.Fatalf("expected 3 interfaces, got %d", len(ifs))
	}
	if ifs[0].Name != "wlan0" || !ifs[0].IsUp() || ifs[0].IsLoopback() {
		t.Fatalf("unexpected wlan0 metadata: %+v", ifs[0])
	}
	addrs, err := ifs[0].Addrs()
	if err != nil || len(addrs) != 2 {
		t.Fatalf("expected 2 parsed addrs on wlan0, got %v (err=%v)", addrs, err)
	}
	// Empty interface must still have non-nil AltAddrs so netmon never calls net.Interface.Addrs().
	if ifs[2].AltAddrs == nil {
		t.Fatal("expected non-nil AltAddrs on empty0")
	}
}

func TestTransportPoolReusesKeepAliveTransport(t *testing.T) {
	m := NewManager()
	pin1 := make([]byte, 32)
	pin2 := make([]byte, 32)
	pin2[0] = 1
	tr1 := m.getOrCreateTransport(nil, "100.88.1.2", "100.88.1.2:443", pin1, "pin1")
	tr2 := m.getOrCreateTransport(nil, "100.88.1.2", "100.88.1.2:443", pin1, "pin1")
	if tr1 != tr2 {
		t.Fatal("expected same pooled http.Transport to be reused for identical endpoint and pin")
	}
	if tr1.DisableKeepAlives {
		t.Fatal("expected HTTP Keep-Alives to be enabled on pooled transport")
	}
	tr3 := m.getOrCreateTransport(nil, "100.88.1.2", "100.88.1.2:443", pin2, "pin2")
	if tr3 == tr1 {
		t.Fatal("expected new transport when certificate pin changes")
	}
}
