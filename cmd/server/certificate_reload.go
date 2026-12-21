package main

import (
	"context"
	"crypto/tls"
	"errors"
	"os"
	"sync/atomic"
	"time"
)

const defaultCertificateReloadInterval = 30 * time.Second

type certificateFileMetadata struct {
	modTime time.Time
	size    int64
}

type certificatePairMetadata struct {
	cert certificateFileMetadata
	key  certificateFileMetadata
}

func (m certificatePairMetadata) equal(other certificatePairMetadata) bool {
	return m.cert.size == other.cert.size && m.cert.modTime.Equal(other.cert.modTime) &&
		m.key.size == other.key.size && m.key.modTime.Equal(other.key.modTime)
}

type servingCertificateSnapshot struct {
	certificate *tls.Certificate
	metadata    certificatePairMetadata
}

// certificateReloader publishes complete, validated pairs. A snapshot is never
// modified after publication, so TLS handshakes need no lock or file I/O.
type certificateReloader struct {
	certFile string
	keyFile  string
	interval time.Duration
	current  atomic.Pointer[servingCertificateSnapshot]
}

func newCertificateReloader(certFile, keyFile string) (*certificateReloader, error) {
	r := &certificateReloader{
		certFile: certFile,
		keyFile:  keyFile,
		interval: defaultCertificateReloadInterval,
	}
	if _, err := r.reload(); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *certificateReloader) tlsConfig() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			snapshot := r.current.Load()
			if snapshot == nil {
				return nil, errors.New("TLS serving certificate is not loaded")
			}
			return snapshot.certificate, nil
		},
	}
}

// reload uses portable filesystem metadata to avoid reading unchanged PEMs.
// Metadata is captured before the read: a concurrent replacement therefore
// causes another reload on the next poll rather than being recorded as loaded.
func (r *certificateReloader) reload() (bool, error) {
	metadata, err := statCertificatePair(r.certFile, r.keyFile)
	if err != nil {
		return false, err
	}
	previous := r.current.Load()
	if previous != nil && previous.metadata.equal(metadata) {
		return false, nil
	}
	certificate, err := tls.LoadX509KeyPair(r.certFile, r.keyFile)
	if err != nil {
		return false, err
	}
	r.current.Store(&servingCertificateSnapshot{certificate: &certificate, metadata: metadata})
	return true, nil
}

func statCertificatePair(certFile, keyFile string) (certificatePairMetadata, error) {
	certInfo, err := os.Stat(certFile)
	if err != nil {
		return certificatePairMetadata{}, err
	}
	keyInfo, err := os.Stat(keyFile)
	if err != nil {
		return certificatePairMetadata{}, err
	}
	return certificatePairMetadata{
		cert: certificateFileMetadata{modTime: certInfo.ModTime(), size: certInfo.Size()},
		key:  certificateFileMetadata{modTime: keyInfo.ModTime(), size: keyInfo.Size()},
	}, nil
}

func (r *certificateReloader) run(ctx context.Context) {
	interval := r.interval
	if interval <= 0 {
		interval = defaultCertificateReloadInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	var lastError string
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			changed, err := r.reload()
			if err != nil {
				// A projected Secret can be temporarily unreadable or a direct writer
				// can expose half a pair. Keep serving the last good certificate and
				// let the next poll retry, without repeating an identical error.
				if message := err.Error(); message != lastError {
					logger.Warn(
						"TLS certificate reload failed; retaining previous certificate",
						"certFile", r.certFile, "keyFile", r.keyFile, "error", err,
					)
					lastError = message
				}
				continue
			}
			if lastError != "" {
				logger.Info("TLS certificate reload recovered", "certFile", r.certFile, "keyFile", r.keyFile)
				lastError = ""
			}
			if changed {
				logger.Info("TLS certificate reloaded", "certFile", r.certFile, "keyFile", r.keyFile)
			}
		}
	}
}
