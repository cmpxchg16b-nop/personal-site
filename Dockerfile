# Multi-stage build for the personal-site server.
#
# Every stage that runs a command is pinned to $BUILDPLATFORM, so apt, the Go
# toolchain, go mod download, the C compiler, and the linker all run natively on
# the build host for every target architecture. No target-architecture binary is
# executed during the build and no QEMU/binfmt emulation is required.
#
# The cgo opus encoder (the music bot's linear PCM path) is cross-compiled:
#   - when TARGETARCH differs from the build host, Debian's cross gcc and cross
#     libc are installed; otherwise the native gcc is used;
#   - the target-architecture libopus-dev/libopusfile-dev/libogg-dev packages
#     are downloaded with the native apt and unpacked with dpkg-deb -x into a
#     sysroot (unpacking runs no target code or maintainer scripts).
# pkg-config is pointed at that sysroot through /opt/cross.env.
#
# The Next.js static export is also built here, in a Node stage pinned to
# $BUILDPLATFORM. Its output is copied into the Go builder for //go:embed, so
# the build context does not need a prebuilt web/site/out.
#
# Every command stage uses $BUILDPLATFORM; only the final stage stays on the
# target platform. The Go binary is fully static; the minimal Node runtime is
# required by the collaboration controller that `serve` supervises.
#
# Build a multi-arch image:
#   docker buildx build --platform linux/amd64,linux/arm64 -t personal-site .

# --- Go modules (native) -----------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.25 AS modules

WORKDIR /src

# Module files first so go mod download is cached across source changes.
# The vendored modules' go.mod files must come along: go.mod's replace
# directives point at them, and go mod download resolves the module graph
# through them.
COPY go.mod go.sum ./
COPY third_party/diago/go.mod third_party/diago/go.mod
COPY third_party/webrtc/go.mod third_party/webrtc/go.mod
RUN go mod download

# --- Web static export (native) ----------------------------------------------
FROM --platform=$BUILDPLATFORM node:22-bookworm AS web-deps

WORKDIR /web
ENV NEXT_TELEMETRY_DISABLED=1

COPY web/site/package.json web/site/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM --platform=$BUILDPLATFORM web-deps AS web-build

# Local node_modules, .next, out, and tsbuildinfo are excluded by .dockerignore.
COPY web/site/ ./
RUN npm run build \
    && test -f out/index.html

FROM scratch AS web-export

COPY --from=web-build /web/out /out

# --- Collaboration controller (native) ---------------------------------------
FROM --platform=$BUILDPLATFORM node:24-bookworm AS collaboration-deps

WORKDIR /collaboration

COPY components/collaboration/package.json components/collaboration/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM --platform=$BUILDPLATFORM collaboration-deps AS collaboration-build

COPY components/collaboration/ ./
RUN npm run build \
    && test -f dist/main.js

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS collaboration-runtime-deps

WORKDIR /collaboration

COPY components/collaboration/package.json components/collaboration/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# --- Target C toolchain and libraries (native) -------------------------------
FROM --platform=$BUILDPLATFORM golang:1.25 AS ctoolchain

ARG TARGETARCH

RUN set -eux; \
    native_arch="$(dpkg --print-architecture)"; \
    case "$TARGETARCH" in \
      amd64) \
        triplet=x86_64-linux-gnu; \
        cross_gcc=gcc-x86-64-linux-gnu; \
        cross_libc=libc6-dev-amd64-cross; \
        ;; \
      arm64) \
        triplet=aarch64-linux-gnu; \
        cross_gcc=gcc-aarch64-linux-gnu; \
        cross_libc=libc6-dev-arm64-cross; \
        ;; \
      *) \
        echo "unsupported target architecture: $TARGETARCH" >&2; \
        exit 1; \
        ;; \
    esac; \
    if [ "$TARGETARCH" != "$native_arch" ]; then \
        dpkg --add-architecture "$TARGETARCH"; \
    fi; \
    apt-get update; \
    if [ "$TARGETARCH" = "$native_arch" ]; then \
        cc=gcc; \
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            ca-certificates pkg-config; \
    else \
        cc="${triplet}-gcc"; \
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            ca-certificates pkg-config "$cross_gcc" "$cross_libc"; \
    fi; \
    mkdir -p /tmp/target-libs /sysroot; \
    cd /tmp/target-libs; \
    apt-get download \
        "libopus-dev:${TARGETARCH}" \
        "libopusfile-dev:${TARGETARCH}" \
        "libogg-dev:${TARGETARCH}"; \
    for deb in ./*.deb; do dpkg-deb -x "$deb" /sysroot; done; \
    printf '%s\n' \
        "export CC=${cc}" \
        "export PKG_CONFIG_SYSROOT_DIR=/sysroot" \
        "export PKG_CONFIG_LIBDIR=/sysroot/usr/lib/${triplet}/pkgconfig:/sysroot/usr/share/pkgconfig" \
        "export PKG_CONFIG_PATH=" \
        > /opt/cross.env; \
    rm -rf /var/lib/apt/lists/* /tmp/target-libs

# --- Builder (native cross-compile) ------------------------------------------
FROM --platform=$BUILDPLATFORM ctoolchain AS builder

WORKDIR /src

# Reuse the module cache downloaded natively by the modules stage.
COPY --from=modules /go/pkg/mod /go/pkg/mod

# Rest of the source (the web export is added from the web-build stage below).
COPY . .

# The export is produced by the web-build stage, not taken from the context.
COPY --from=web-export /out web/site/out

# Declared here (after the module and toolchain layers) so those layers stay
# cached across target architectures.
ARG TARGETOS
ARG TARGETARCH
RUN set -eux; \
    . /opt/cross.env; \
    CGO_ENABLED=1 GOOS="${TARGETOS}" GOARCH="${TARGETARCH}" \
        go build -tags=netgo,osusergo -trimpath \
        -ldflags="-s -w -linkmode=external -extldflags '-static -lm -logg -lopus'" \
        -o /personal-site ./cmd/server

# --- Runtime: static Go binary + Node collaboration child --------------------
FROM node:24-bookworm-slim

LABEL org.opencontainers.image.title="personal-site"

WORKDIR /app

# Run as a non-root numeric user, as in the previous scratch runtime.
USER 65532:65532

COPY --from=builder /personal-site /usr/local/bin/personal-site
COPY --from=collaboration-build /collaboration/dist /app/components/collaboration/dist
COPY --from=collaboration-runtime-deps /collaboration/node_modules /app/components/collaboration/node_modules
# Keep the public CA roots explicit for Go HTTPS audio sources and WSS clients.
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

EXPOSE 8080

# The health check reuses the static server binary rather than adding curl:
# `serve --healthz-probe` GETs /api/healthz on the loopback address. The probe
# port follows the ADDR environment variable, like the server's --addr flag.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/personal-site", "serve", "--healthz-probe"]

ENTRYPOINT ["/usr/local/bin/personal-site"]
