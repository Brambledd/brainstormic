package main

/*
#include <stdlib.h>
*/
import "C"
import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unsafe"

	"brainstormic/tsnet/internal/node"
	"tailscale.com/net/netmon"
)

var (
	once sync.Once
	mgr  *node.Manager

	netIfMu sync.RWMutex
	netIfs  []netmon.Interface
)

func init() {
	// Android 11+ (API 30+) SELinux blocks Go's stdlib net.Interfaces() (RTM_GETLINK).
	// Register an Android-supplied interface getter before netmon.New() ever runs.
	netmon.RegisterInterfaceGetter(getAndroidInterfaces)

	// Android 14+ (API 34+) moved system CA roots into the Conscrypt APEX module,
	// which Go 1.24's x509 root_linux.go does not scan by default.
	if os.Getenv("SSL_CERT_DIR") == "" {
		if st, err := os.Stat("/apex/com.android.conscrypt/cacerts"); err == nil && st.IsDir() {
			_ = os.Setenv(
				"SSL_CERT_DIR",
				"/apex/com.android.conscrypt/cacerts:/system/etc/security/cacerts:/data/misc/keychain/certs-added",
			)
		}
	}
}

func getAndroidInterfaces() ([]netmon.Interface, error) {
	netIfMu.RLock()
	defer netIfMu.RUnlock()
	if len(netIfs) == 0 {
		return []netmon.Interface{}, nil
	}
	copied := make([]netmon.Interface, len(netIfs))
	copy(copied, netIfs)
	return copied, nil
}

func getManager() *node.Manager {
	once.Do(func() {
		mgr = node.NewManager()
	})
	return mgr
}

func marshalJSON(v any) *C.char {
	raw, err := json.Marshal(v)
	if err != nil {
		return C.CString(`{"state":"error","error":"marshal failed"}`)
	}
	return C.CString(string(raw))
}

//export BsTsnetUpdateNetwork
func BsTsnetUpdateNetwork(interfacesJSON *C.char, defaultIfName *C.char) {
	raw := C.GoString(interfacesJSON)
	if parsed, err := node.ParseAndroidInterfacesJSON(raw); err == nil {
		netIfMu.Lock()
		netIfs = parsed
		netIfMu.Unlock()
	}
	netmon.UpdateLastKnownDefaultRouteInterface(strings.TrimSpace(C.GoString(defaultIfName)))
}

//export BsTsnetStart
func BsTsnetStart(stateDir *C.char, hostname *C.char, controlURL *C.char) *C.char {
	dir := strings.TrimSpace(C.GoString(stateDir))
	if dir != "" && os.Getenv("TMPDIR") == "" {
		tmp := filepath.Join(dir, "tmp")
		if err := os.MkdirAll(tmp, 0o700); err == nil {
			_ = os.Setenv("TMPDIR", tmp)
		}
	}
	m := getManager()
	err := m.Start(dir, C.GoString(hostname), C.GoString(controlURL), nil)
	if err != nil {
		return marshalJSON(node.Status{State: "error", Error: err.Error()})
	}
	return marshalJSON(m.Status())
}

//export BsTsnetStatus
func BsTsnetStatus() *C.char {
	return marshalJSON(getManager().Status())
}

//export BsTsnetLogout
func BsTsnetLogout() *C.char {
	m := getManager()
	if err := m.Logout(); err != nil {
		return marshalJSON(node.Status{State: "error", Error: err.Error()})
	}
	return marshalJSON(m.Status())
}

//export BsTsnetStop
func BsTsnetStop() {
	getManager().Stop()
}

//export BsTsnetRequest
func BsTsnetRequest(address *C.char, path *C.char, pin *C.char, token *C.char, bodyJSON *C.char, timeoutMs C.int) *C.char {
	res := getManager().PinnedHTTPSRequest(
		C.GoString(address),
		C.GoString(path),
		C.GoString(pin),
		C.GoString(token),
		C.GoString(bodyJSON),
		int(timeoutMs),
	)
	return marshalJSON(res)
}

//export BsTsnetFree
func BsTsnetFree(ptr *C.char) {
	if ptr != nil {
		C.free(unsafe.Pointer(ptr))
	}
}

func main() {}
