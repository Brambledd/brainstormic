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
