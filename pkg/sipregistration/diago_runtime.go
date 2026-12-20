package sipregistration

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/emiago/diago"
	"github.com/emiago/sipgo"
	"github.com/emiago/sipgo/sip"
)

// diagoRuntime owns one account's UA, listener, and REGISTER transaction. The
// listener uses an ephemeral port: credentials are independent UAs and no
// account monopolizes a host-wide SIP port.
type diagoRuntime struct {
	transaction    *diago.RegisterTransaction
	ua             *sipgo.UserAgent
	dg             *diago.Diago
	proxyHost      string
	proxyPort      int
	mediaBindIP    net.IP
	operationCtx   context.Context
	stopOperations context.CancelFunc
	stopServing    context.CancelFunc
	closeOnce      sync.Once
	closeErr       error
}

func newDiagoRuntime(credential Credential, manager *Manager) (runtime, error) {
	return newDiagoRuntimeContext(context.Background(), credential, manager)
}

func newDiagoRuntimeContext(ctx context.Context, credential Credential, manager *Manager) (runtime, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dialHost := strings.Trim(credential.registrarHost, "[]")
	port := credential.registrarPort
	if port == 0 {
		port = defaultRegistrarPort(credential.Transport)
	}
	uaOptions := []sipgo.UserAgentOption{sipgo.WithUserAgent(credential.Username)}
	var serverTLS *tls.Config
	if credential.Transport == TransportTLS {
		// Outbound registrar certificates are verified against the system roots.
		uaOptions = append(uaOptions, sipgo.WithUserAgenTLSConfig(&tls.Config{MinVersion: tls.VersionTLS12, ServerName: strings.Trim(credential.registrarHost, "[]")}))
		certificate, err := ephemeralServerCertificate(credential.registrarHost)
		if err != nil {
			return nil, fmt.Errorf("create TLS listener certificate: %w", err)
		}
		// A TLS listener also needs a certificate. This ephemeral certificate is
		// only for inbound connections to this UA; it is not used to trust the
		// registrar. Deployments requiring mutual TLS or a stable inbound identity
		// need explicit certificate configuration (see docs/user-sip-subsystem.md).
		serverTLS = &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12}
	}
	ua, err := sipgo.NewUA(uaOptions...)
	if err != nil {
		return nil, err
	}
	stackCtx, stopServing := context.WithCancel(context.Background())
	// Cancel setup with the worker, but detach that callback before handing out
	// the runtime. Worker cancellation initiates de-REGISTER; the listener must
	// stay alive until that transaction has finished.
	stopSetupCancellation := context.AfterFunc(ctx, stopServing)
	// Every setup return releases the callback; the successful handoff below
	// explicitly stops it before worker cancellation can affect live serving.
	defer stopSetupCancellation()
	operationCtx, stopOperations := context.WithCancel(stackCtx)
	closeStack := func() {
		stopOperations()
		stopServing()
		_ = ua.Close()
	}
	bindHost := sourceAddressForContext(ctx, dialHost, port)
	if err := ctx.Err(); err != nil {
		closeStack()
		return nil, err
	}
	mediaBindIP := net.ParseIP(bindHost)
	if mediaBindIP == nil || mediaBindIP.IsUnspecified() {
		network := "ip4"
		if mediaBindIP != nil && mediaBindIP.To4() == nil {
			network = "ip6"
		}
		if resolved, _, resolveErr := sip.ResolveInterfacesIP(network, nil); resolveErr == nil {
			mediaBindIP = resolved
		}
	}
	// Bind each callback to this exact runtime. A stale listener must never
	// acquire a replacement generation's lease for the same AOR.
	runtime := &diagoRuntime{
		ua:             ua,
		proxyHost:      dialHost,
		proxyPort:      port,
		mediaBindIP:    mediaBindIP,
		operationCtx:   operationCtx,
		stopOperations: stopOperations,
		stopServing:    stopServing,
	}
	dg := diago.NewDiago(ua,
		diago.WithLogger(manager.logger),
		diago.WithTransport(diago.Transport{
			ID:        string(credential.Transport),
			Transport: string(credential.Transport),
			BindHost:  bindHost,
			BindPort:  0,
			TLSConf:   serverTLS,
		}),
		diago.WithMessageHandler(func(request *sip.Request, transaction sip.ServerTransaction) error {
			return manager.handleRuntimeInboundMessage(runtime, request, transaction)
		}),
		diago.WithServerRequestMiddleware(func(next sipgo.RequestHandler) sipgo.RequestHandler {
			return func(request *sip.Request, transaction sip.ServerTransaction) {
				// The user service has one fixed SDP negotiation per call. Diago's
				// default would otherwise silently accept re-INVITE/hold SDP updates.
				if request.Method == sip.INVITE && request.To() != nil && request.To().Params != nil && request.To().Params.Has("tag") {
					_ = transaction.Respond(sip.NewResponseFromRequest(request, 488, "Not Acceptable Here", nil))
					return
				}
				next(request, transaction)
			}
		}),
	)
	runtime.dg = dg
	if err := dg.ServeBackground(stackCtx, func(dialog *diago.DialogServerSession) {
		manager.handleRuntimeInboundInvite(runtime, dialog)
	}); err != nil {
		closeStack()
		return nil, fmt.Errorf("start SIP listener: %w", err)
	}
	if credential.Transport == TransportUDP {
		if err := waitDiagoUDPConnection(ctx, ua, bindHost); err != nil {
			closeStack()
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		closeStack()
		return nil, err
	}

	scheme := "sip"
	if credential.Transport == TransportTLS {
		scheme = "sips"
	}
	params := sip.NewParams()
	params.Add("transport", string(credential.Transport))
	recipient := sip.Uri{
		Scheme:    scheme,
		User:      credential.Username,
		Host:      credential.registrarHost,
		Port:      port,
		UriParams: params,
	}
	transaction, err := dg.RegisterTransaction(ctx, recipient, diago.RegisterOptions{
		Username:  credential.Username,
		Password:  credential.Password,
		ProxyHost: net.JoinHostPort(dialHost, strconv.Itoa(port)),
		Expiry:    manager.registrationExpiry,
	})
	if err != nil {
		closeStack()
		return nil, err
	}
	from := &sip.FromHeader{
		Address: sip.Uri{Scheme: "sip", User: credential.Username, Host: credential.registrarHost},
		Params:  sip.NewParams(),
	}
	from.Params.Add("tag", sip.GenerateTagN(16))
	transaction.Origin.AppendHeader(from)
	// Keep the Contact user equal to the AOR user even if the UA default changes.
	transaction.Origin.Contact().Address.User = credential.Username
	runtime.transaction = transaction
	if !stopSetupCancellation() {
		closeStack()
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		closeStack()
		return nil, err
	}
	return runtime, nil
}

// waitDiagoUDPConnection closes Diago's startup gap: ListenReady fires after
// the socket bind but before sipgo's ServeUDP registers that socket in its
// connection pool. A first REGISTER/INVITE must not attempt a second bind of
// the same local address while that registration is still in flight.
func waitDiagoUDPConnection(ctx context.Context, ua *sipgo.UserAgent, bindHost string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultAttemptTimeout)
	defer cancel()
	pool := ua.TransportLayer().Pool("udp")
	if pool == nil {
		return errors.New("SIP UDP transport has no connection pool")
	}
	for {
		ports := ua.TransportLayer().ListenPorts("udp")
		if len(ports) == 1 {
			address := net.JoinHostPort(bindHost, strconv.Itoa(ports[0]))
			if connection := pool.Get(address); connection != nil {
				_, _ = connection.TryClose()
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("wait for SIP UDP listener connection: %w", ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
}

func (r *diagoRuntime) Register(ctx context.Context) error {
	return r.transaction.Register(ctx)
}

func (r *diagoRuntime) Refresh(ctx context.Context) error {
	return r.transaction.Qualify(ctx)
}

func (r *diagoRuntime) Unregister(ctx context.Context) error {
	return r.transaction.Unregister(ctx)
}

func (r *diagoRuntime) Expiry() time.Duration {
	return r.transaction.Expiry()
}

func (r *diagoRuntime) Close() error {
	r.closeOnce.Do(func() {
		r.StopOperations()
		r.stopServing()
		r.closeErr = r.ua.Close()
	})
	return r.closeErr
}

func defaultRegistrarPort(transport Transport) int {
	if transport == TransportTLS {
		return 5061
	}
	return 5060
}

// sourceAddressFor chooses the same local address the kernel would use toward
// the registrar. A UDP dial performs route selection without sending traffic;
// that answer is also appropriate for TCP/TLS/WS listener binding.
func sourceAddressFor(host string, port int) string {
	return sourceAddressForContext(context.Background(), host, port)
}

func sourceAddressForContext(ctx context.Context, host string, port int) string {
	bareHost := strings.Trim(host, "[]")
	fallback := "0.0.0.0"
	if ip := net.ParseIP(bareHost); ip != nil && ip.To4() == nil {
		fallback = "::"
	}
	connection, err := (&net.Dialer{}).DialContext(ctx, "udp", net.JoinHostPort(bareHost, strconv.Itoa(port)))
	if err != nil {
		if ip := net.ParseIP(bareHost); ip != nil && ip.To4() == nil {
			return "::"
		}
		return fallback
	}
	defer connection.Close()
	local, ok := connection.LocalAddr().(*net.UDPAddr)
	if !ok {
		return fallback
	}
	return local.IP.String()
}

// ephemeralServerCertificate creates a short-lived, process-local certificate
// for the TLS listener. Outbound trust remains independent and system-rooted.
func ephemeralServerCertificate(host string) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "personal-site SIP UA"},
		NotBefore:    now.Add(-time.Minute),
		NotAfter:     now.Add(30 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	bareHost := strings.Trim(host, "[]")
	if ip := net.ParseIP(bareHost); ip != nil {
		template.IPAddresses = []net.IP{ip}
	} else if bareHost != "" {
		template.DNSNames = []string{bareHost}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}
