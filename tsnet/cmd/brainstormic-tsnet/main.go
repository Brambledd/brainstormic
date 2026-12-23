package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"brainstormic/tsnet/internal/node"
)

type command struct {
	Cmd    string `json:"cmd"`
	Target string `json:"target,omitempty"`
}

type event struct {
	Event    string `json:"event"`
	State    string `json:"state,omitempty"`
	IP       string `json:"ip,omitempty"`
	DNSName  string `json:"dnsName,omitempty"`
	LoginURL string `json:"loginUrl,omitempty"`
	Account  string `json:"account,omitempty"`
	Address  string `json:"address,omitempty"`
	Port     int    `json:"port,omitempty"`
	Error    string `json:"error,omitempty"`
}

func main() {
	stateDir := flag.String("state-dir", "", "Tailscale state directory")
	hostname := flag.String("hostname", "brainstormic-pc", "Tailscale node hostname")
	controlURL := flag.String("control-url", "", "Optional custom control server URL")
	flag.Parse()

	var writeMu sync.Mutex
	emit := func(ev event) {
		raw, err := json.Marshal(ev)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = os.Stdout.Write(append(raw, '\n'))
		writeMu.Unlock()
	}

	mgr := node.NewManager()
	defer mgr.Stop()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		mgr.Stop()
		os.Exit(0)
	}()

	onStatus := func(st node.Status) {
		emit(event{
			Event:    "status",
			State:    st.State,
			IP:       st.IP,
			DNSName:  st.DNSName,
			LoginURL: st.LoginURL,
			Account:  st.Account,
			Error:    st.Error,
		})
	}

	if err := mgr.Start(*stateDir, *hostname, *controlURL, onStatus); err != nil {
		emit(event{Event: "error", Error: err.Error()})
		os.Exit(1)
	}

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 8192), 65536)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var req command
		if err := json.Unmarshal(line, &req); err != nil {
			emit(event{Event: "error", Error: "invalid command json"})
			continue
		}
		switch req.Cmd {
		case "status":
			onStatus(mgr.Status())
		case "forward":
			addr, port, err := mgr.StartForward(req.Target)
			if err != nil {
				emit(event{Event: "error", Error: fmt.Sprintf("forward failed: %v", err)})
			} else {
				emit(event{Event: "forwarding", Address: addr, Port: port})
			}
		case "stop_forward":
			mgr.StopForward()
			emit(event{Event: "forward_stopped"})
		case "logout":
			if err := mgr.Logout(); err != nil {
				emit(event{Event: "error", Error: err.Error()})
			}
		case "shutdown":
			mgr.Stop()
			return
		default:
			emit(event{Event: "error", Error: "unknown command: " + req.Cmd})
		}
	}
	// Parent closed stdin -> exit cleanly
	mgr.Stop()
}
