# syntax=docker/dockerfile:1
# Build stages run on the native build platform and cross-compile, so multi-arch
# images don't need to emulate npm / go under QEMU.

# ---- frontend (architecture independent) ----
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---- backend (embeds the pre-compressed frontend) ----
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS server
ARG TARGETOS TARGETARCH
ARG VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY web/embed.go ./web/embed.go
COPY --from=web /src/web/dist ./web/dist
RUN mkdir -p /out/data /out/tmp && \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/qingjian ./cmd/qingjian

# ---- minimal zero-OS runtime ----
FROM scratch
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=server /out/data /data
COPY --from=server /out/tmp /tmp
COPY --from=server /out/qingjian /usr/local/bin/qingjian
ENV TZ=Asia/Shanghai \
    QINGJIAN_ADDR=:8080 \
    QINGJIAN_DATA=/data
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["/usr/local/bin/qingjian", "-healthcheck"]
ENTRYPOINT ["/usr/local/bin/qingjian"]
