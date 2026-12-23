package main

/*
#include <stdlib.h>
*/
import "C"
import (
	"encoding/json"
	"sync"
	"unsafe"

	"brainstormic/tsnet/internal/node"
)

var (
	once sync.Once
	mgr  *node.Manager
)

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

//export BsTsnetStart
func BsTsnetStart(stateDir *C.char, hostname *C.char, controlURL *C.char) *C.char {
	m := getManager()
	err := m.Start(C.GoString(stateDir), C.GoString(hostname), C.GoString(controlURL), nil)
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
