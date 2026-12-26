# syntax=docker/dockerfile:1
# Build stages run on the native build platform and cross-compile, so multi-arch
# images don't need to emulate npm / go under QEMU.

# ---- frontend (architecture independent) ----
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---- backend (embeds the pre-compressed frontend) ----
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS server
ARG TARGETOS TARGETARCH
ARG VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY web/embed.go ./web/embed.go
COPY --from=web /src/web/dist ./web/dist
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    mkdir -p /out/data /out/tmp && \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/qingjian ./cmd/qingjian

# ---- ~12 KB static-musl healthcheck probe & minimal zoneinfo ----
FROM alpine:3.21 AS healthcheck
RUN apk add --no-cache gcc musl-dev tzdata && mkdir -p /out
COPY <<'EOF' /tmp/healthcheck.c
#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

int main(void) {
    const char *addr = getenv("QINGJIAN_ADDR");
    int port = 8080;
    if (addr && *addr) {
        const char *colon = strrchr(addr, ':');
        if (colon && colon[1]) {
            int p = atoi(colon + 1);
            if (p > 0 && p <= 65535) port = p;
        }
    }
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return 1;
    struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)port);
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
        close(fd);
        return 1;
    }
    static const char req[] = "GET /healthz HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if (write(fd, req, sizeof(req) - 1) < 0) {
        close(fd);
        return 1;
    }
    char buf[64];
    ssize_t n = read(fd, buf, sizeof(buf));
    close(fd);
    return (n >= 12 && memcmp(buf, "HTTP/1.", 7) == 0 && memcmp(buf + 9, "200", 3) == 0) ? 0 : 1;
}
EOF
RUN gcc -static -Os -s -fno-ident -fno-asynchronous-unwind-tables -Wl,--gc-sections /tmp/healthcheck.c -o /out/healthcheck

# ---- minimal zero-OS non-root runtime ----
FROM scratch
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=healthcheck /usr/share/zoneinfo/Asia/Shanghai /usr/share/zoneinfo/Asia/Shanghai
COPY --from=server --chown=65532:65532 /out/data /data
COPY --from=server --chown=65532:65532 /out/tmp /tmp
COPY --from=healthcheck /out/healthcheck /usr/local/bin/healthcheck
COPY --from=server /out/qingjian /usr/local/bin/qingjian
ENV TZ=Asia/Shanghai \
    GOMEMLIMIT=192MiB \
    GOGC=75 \
    QINGJIAN_ADDR=:8080 \
    QINGJIAN_DATA=/data
USER 65532:65532
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["/usr/local/bin/healthcheck"]
ENTRYPOINT ["/usr/local/bin/qingjian"]
