# Multi-stage build for the personal-site server.
#
# The builder runs on each target platform so cgo can compile and statically
# link libopus for the music bot's linear PCM path. Buildx uses the host's
# registered emulation when a target differs from the build host. The resulting
# Go binary is fully static, so the runtime remains scratch.
#
# The web assets (web/site/out) must exist in the build context; they are
# embedded into the binary at compile time via //go:embed all:web/site/out.
# Build them first (cd web/site && npm ci && npm run build) or let CI do it.
#
# Build a multi-arch image:
#   docker buildx build --platform linux/amd64,linux/arm64 -t personal-site .

# --- Builder -----------------------------------------------------------------
FROM golang:1.25 AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libopus-dev libopusfile-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src

# Module files first so go mod download is cached across source changes.
# The vendored modules' go.mod files must come along: go.mod's replace
# directives point at them, and go mod download resolves the module graph
# through them.
COPY go.mod go.sum ./
COPY third_party/diago/go.mod third_party/diago/go.mod
COPY third_party/webrtc/go.mod third_party/webrtc/go.mod
RUN go mod download

# Rest of the source, including web/site/out for the embed.
COPY . .

# Declared here (after go mod download) so preceding layers stay cached across
# target architectures.
ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=1 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -tags=netgo,osusergo -trimpath \
    -ldflags="-s -w -linkmode=external -extldflags '-static -lm -logg -lopus'" \
    -o /personal-site ./cmd/server

# --- Runtime -----------------------------------------------------------------
FROM scratch

LABEL org.opencontainers.image.title="personal-site"

WORKDIR /app

# Run as a non-root user (numeric UID; no /etc/passwd needed with scratch).
USER 65532:65532

COPY --from=builder /personal-site /usr/local/bin/personal-site
# HTTPS audio sources need the public CA roots, which scratch does not provide.
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

EXPOSE 8080

# The runtime image is scratch — no shell, no curl — so the health check
# reuses the server binary itself: `serve --healthz-probe` GETs /api/healthz
# on the loopback address and exits non-zero on failure. The probe port
# follows the ADDR environment variable, like the server's --addr flag.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/personal-site", "serve", "--healthz-probe"]

ENTRYPOINT ["/usr/local/bin/personal-site"]
