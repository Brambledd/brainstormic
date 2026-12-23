package node

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

type Status struct {
	State    string `json:"state"`
	IP       string `json:"ip,omitempty"`
	DNSName  string `json:"dnsName,omitempty"`
	LoginURL string `json:"loginUrl,omitempty"`
	Account  string `json:"account,omitempty"`
	Error    string `json:"error,omitempty"`
}

type RequestResult struct {
	Status int    `json:"status,omitempty"`
	Body   string `json:"body,omitempty"`
	Code   string `json:"code,omitempty"`
	Error  string `json:"error,omitempty"`
}

type Manager struct {
	mu           sync.Mutex
	srv          *tsnet.Server
	cancel       context.CancelFunc
	status       Status
	onStatus     func(Status)
	stateDir     string
	hostname     string
	controlURL   string
	fwdListener  net.Listener
	fwdCancel    context.CancelFunc
	fwdConns     map[net.Conn]struct{}
	fwdAddress   string
	fwdPort      int
	loginStarted bool
}

func NewManager() *Manager {
	return &Manager{
		status:   Status{State: "stopped"},
		fwdConns: make(map[net.Conn]struct{}),
	}
}

func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

func (m *Manager) emitStatusLocked(next Status) {
	if m.status == next {
		return
	}
	m.status = next
	cb := m.onStatus
	if cb != nil {
		go cb(next)
	}
}

func (m *Manager) Start(stateDir, hostname, controlURL string, onStatus func(Status)) error {
	m.mu.Lock()
	if m.srv != nil {
		m.onStatus = onStatus
		cur := m.status
		m.mu.Unlock()
		if onStatus != nil {
			go onStatus(cur)
		}
		return nil
	}
	if strings.TrimSpace(stateDir) == "" {
		m.mu.Unlock()
		return errors.New("missing stateDir")
	}
	if strings.TrimSpace(hostname) == "" {
		hostname = "brainstormic"
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		m.mu.Unlock()
		return err
	}

	srv := &tsnet.Server{
		Dir:        stateDir,
		Hostname:   hostname,
		ControlURL: strings.TrimSpace(controlURL),
		Logf:       func(string, ...any) {},
		UserLogf:   func(string, ...any) {},
	}
	if err := srv.Start(); err != nil {
		m.mu.Unlock()
		return err
	}
	lc, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		m.mu.Unlock()
		return err
	}

	ctx, cancel := context.WithCancel(context.Background())
	m.srv = srv
	m.cancel = cancel
	m.onStatus = onStatus
	m.stateDir = stateDir
	m.hostname = hostname
	m.controlURL = strings.TrimSpace(controlURL)
	m.loginStarted = false
	m.emitStatusLocked(Status{State: "starting"})
	m.mu.Unlock()

	go m.watchLoop(ctx, srv, lc)
	return nil
}

func (m *Manager) watchLoop(ctx context.Context, srv *tsnet.Server, lc *local.Client) {
	watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyInitialNetMap|ipn.NotifyInitialPrefs)
	if err != nil {
		m.mu.Lock()
		if m.srv == srv {
			m.emitStatusLocked(Status{State: "error", Error: err.Error()})
		}
		m.mu.Unlock()
		return
	}
	defer watcher.Close()

	var currentLoginURL string
	for {
		n, err := watcher.Next()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			m.mu.Lock()
			if m.srv == srv {
				m.emitStatusLocked(Status{State: "error", Error: err.Error()})
			}
			m.mu.Unlock()
			return
		}

		if n.BrowseToURL != nil && *n.BrowseToURL != "" {
			currentLoginURL = *n.BrowseToURL
		}

		var state ipn.State
		if n.State != nil {
			state = *n.State
		} else {
			if st, stErr := lc.StatusWithoutPeers(ctx); stErr == nil && st != nil {
				switch st.BackendState {
				case "Running":
					state = ipn.Running
				case "NeedsLogin":
					state = ipn.NeedsLogin
				case "Starting":
					state = ipn.Starting
				case "Stopped":
					state = ipn.Stopped
				}
			}
		}

		switch state {
		case ipn.NeedsLogin:
			m.mu.Lock()
			needTrigger := !m.loginStarted && currentLoginURL == ""
			if needTrigger {
				m.loginStarted = true
			}
			m.emitStatusLocked(Status{
				State:    "needs_login",
				LoginURL: currentLoginURL,
			})
			m.mu.Unlock()
			if needTrigger {
				go func() {
					_ = lc.StartLoginInteractive(ctx)
				}()
			}

		case ipn.Running:
			currentLoginURL = ""
			ip4, _ := srv.TailscaleIPs()
			var ipStr, dnsName, account string
			if ip4.IsValid() {
				ipStr = ip4.String()
			}
			if st, stErr := lc.StatusWithoutPeers(ctx); stErr == nil && st != nil {
				if ipStr == "" {
					for _, addr := range st.TailscaleIPs {
						if addr.Is4() {
							ipStr = addr.String()
							break
						}
					}
				}
				if st.Self != nil {
					dnsName = strings.TrimSuffix(st.Self.DNSName, ".")
					if prof, ok := st.User[st.Self.UserID]; ok {
						account = prof.LoginName
					}
				}
			}
			m.mu.Lock()
			if m.srv == srv {
				if ipStr != "" {
					m.emitStatusLocked(Status{
						State:   "running",
						IP:      ipStr,
						DNSName: dnsName,
						Account: account,
					})
				} else {
					m.emitStatusLocked(Status{State: "starting"})
				}
			}
			m.mu.Unlock()

		case ipn.Starting:
			m.mu.Lock()
			if m.srv == srv {
				if currentLoginURL != "" {
					m.emitStatusLocked(Status{State: "needs_login", LoginURL: currentLoginURL})
				} else {
					m.emitStatusLocked(Status{State: "starting"})
				}
			}
			m.mu.Unlock()

		default:
			if currentLoginURL != "" {
				m.mu.Lock()
				if m.srv == srv {
					m.emitStatusLocked(Status{State: "needs_login", LoginURL: currentLoginURL})
				}
				m.mu.Unlock()
			}
		}
	}
}

func isLoopbackTarget(addr string) bool {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || port == "" {
		return false
	}
	return host == "127.0.0.1"
}

func randomPort() int {
	n, err := rand.Int(rand.Reader, big.NewInt(16000))
	if err != nil {
		return 44343
	}
	return 42000 + int(n.Int64())
}

func (m *Manager) StartForward(targetAddr string) (string, int, error) {
	if !isLoopbackTarget(targetAddr) {
		return "", 0, errors.New("forward target must be 127.0.0.1:<port>")
	}
	m.StopForward()

	m.mu.Lock()
	srv := m.srv
	st := m.status
	m.mu.Unlock()
	if srv == nil || st.State != "running" || st.IP == "" {
		return "", 0, errors.New("tailnet is not running")
	}

	var ln net.Listener
	var port int
	var err error
	for i := 0; i < 8; i++ {
		port = randomPort()
		ln, err = srv.Listen("tcp", fmt.Sprintf(":%d", port))
		if err == nil {
			break
		}
	}
	if err != nil {
		return "", 0, err
	}

	fwdCtx, fwdCancel := context.WithCancel(context.Background())
	address := fmt.Sprintf("%s:%d", st.IP, port)

	m.mu.Lock()
	m.fwdListener = ln
	m.fwdCancel = fwdCancel
	m.fwdAddress = address
	m.fwdPort = port
	m.mu.Unlock()

	go m.acceptLoop(fwdCtx, ln, targetAddr)
	return address, port, nil
}

func (m *Manager) acceptLoop(ctx context.Context, ln net.Listener, targetAddr string) {
	for {
		client, err := ln.Accept()
		if err != nil {
			return
		}
		go m.pipeConn(ctx, client, targetAddr)
	}
}

func (m *Manager) pipeConn(ctx context.Context, client net.Conn, targetAddr string) {
	defer client.Close()
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	upstream, err := dialer.DialContext(ctx, "tcp", targetAddr)
	if err != nil {
		return
	}
	defer upstream.Close()

	m.mu.Lock()
	m.fwdConns[client] = struct{}{}
	m.fwdConns[upstream] = struct{}{}
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.fwdConns, client)
		delete(m.fwdConns, upstream)
		m.mu.Unlock()
	}()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstream, client)
		if tc, ok := upstream.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(client, upstream)
		_ = client.Close()
	}()
	wg.Wait()
}

func (m *Manager) StopForward() {
	m.mu.Lock()
	ln := m.fwdListener
	cancel := m.fwdCancel
	conns := make([]net.Conn, 0, len(m.fwdConns))
	for c := range m.fwdConns {
		conns = append(conns, c)
	}
	m.fwdListener = nil
	m.fwdCancel = nil
	m.fwdAddress = ""
	m.fwdPort = 0
	m.fwdConns = make(map[net.Conn]struct{})
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
	for _, c := range conns {
		_ = c.Close()
	}
}

func (m *Manager) Logout() error {
	m.StopForward()
	m.mu.Lock()
	srv := m.srv
	stateDir := m.stateDir
	hostname := m.hostname
	controlURL := m.controlURL
	onStatus := m.onStatus
	m.mu.Unlock()

	if srv != nil {
		if lc, err := srv.LocalClient(); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = lc.Logout(ctx)
			cancel()
		}
	}
	m.Stop()
	if stateDir != "" {
		_ = os.RemoveAll(stateDir)
	}
	if stateDir != "" {
		return m.Start(stateDir, hostname, controlURL, onStatus)
	}
	return nil
}

func (m *Manager) Stop() {
	m.StopForward()
	m.mu.Lock()
	cancel := m.cancel
	srv := m.srv
	m.cancel = nil
	m.srv = nil
	m.loginStarted = false
	m.emitStatusLocked(Status{State: "stopped"})
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if srv != nil {
		_ = srv.Close()
	}
}

func isAllowedRemoteIP(host string) bool {
	ip := net.ParseIP(host).To4()
	if ip == nil {
		return false
	}
	a, b := ip[0], ip[1]
	return a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31) || (a == 100 && b >= 64 && b <= 127)
}

func (m *Manager) PinnedHTTPSRequest(address, path, pinHex, token, bodyJSON string, timeoutMs int) RequestResult {
	host, port, err := net.SplitHostPort(address)
	if err != nil || port == "" || !isAllowedRemoteIP(host) {
		return RequestResult{Code: "network", Error: "invalid target address"}
	}
	if !strings.HasPrefix(path, "/") || strings.ContainsAny(path, " \r\n") {
		return RequestResult{Code: "network", Error: "invalid request path"}
	}
	pinBytes, err := hex.DecodeString(strings.ToLower(strings.TrimSpace(pinHex)))
	if err != nil || len(pinBytes) != 32 {
		return RequestResult{Code: "tls", Error: "invalid certificate pin"}
	}
	if timeoutMs <= 0 || timeoutMs > 30000 {
		timeoutMs = 8000
	}

	m.mu.Lock()
	srv := m.srv
	st := m.status
	m.mu.Unlock()
	if srv == nil || st.State != "running" {
		return RequestResult{Code: "network", Error: "tailnet not connected"}
	}

	tlsFailed := false
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return srv.Dial(ctx, network, addr)
		},
		DisableKeepAlives: true,
		TLSClientConfig: &tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: true,
			VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
				if len(rawCerts) != 1 {
					tlsFailed = true
					return errors.New("unexpected certificate chain")
				}
				sum := sha256.Sum256(rawCerts[0])
				if subtle.ConstantTimeCompare(sum[:], pinBytes) != 1 {
					tlsFailed = true
					return errors.New("certificate pin mismatch")
				}
				leaf, parseErr := x509.ParseCertificate(rawCerts[0])
				if parseErr != nil {
					tlsFailed = true
					return parseErr
				}
				now := time.Now()
				if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
					tlsFailed = true
					return errors.New("certificate expired or not yet valid")
				}
				if verifyErr := leaf.VerifyHostname(host); verifyErr != nil {
					tlsFailed = true
					return verifyErr
				}
				return nil
			},
		},
	}
	defer transport.CloseIdleConnections()

	client := &http.Client{
		Transport: transport,
		Timeout:   time.Duration(timeoutMs) * time.Millisecond,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	method := http.MethodGet
	var bodyReader io.Reader
	if bodyJSON != "" {
		method = http.MethodPost
		bodyReader = bytes.NewBufferString(bodyJSON)
	}
	req, err := http.NewRequest(method, "https://"+address+path, bodyReader)
	if err != nil {
		return RequestResult{Code: "network", Error: err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if bodyJSON != "" {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := client.Do(req)
	if err != nil {
		if tlsFailed {
			return RequestResult{Code: "tls", Error: err.Error()}
		}
		return RequestResult{Code: "network", Error: err.Error()}
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		return RequestResult{Status: 401, Code: "expired", Error: "unauthorized"}
	}
	if resp.StatusCode != http.StatusOK {
		return RequestResult{Status: resp.StatusCode, Code: "rejected", Error: fmt.Sprintf("status %d", resp.StatusCode)}
	}
	const maxBody = 8 * 1024 * 1024
	limited := io.LimitReader(resp.Body, maxBody+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return RequestResult{Code: "network", Error: err.Error()}
	}
	if len(raw) > maxBody {
		return RequestResult{Code: "network", Error: "response too large"}
	}
	return RequestResult{Status: 200, Body: string(raw)}
}
