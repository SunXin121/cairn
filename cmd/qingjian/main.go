package main

import (
	"context"
	"errors"
	"flag"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"qingjian/internal/server"
	"qingjian/web"
)

// version is set at build time via -ldflags "-X main.version=..."
var version = "dev"

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int64) int64 {
	if v, err := strconv.ParseInt(os.Getenv(key), 10, 64); err == nil && v > 0 {
		return v
	}
	return def
}

func envBoolPtr(key string) *bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true":
		v := true
		return &v
	case "0", "false":
		v := false
		return &v
	default:
		return nil
	}
}

func runHealthcheck(addr string) int {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		port = "8080"
		host = "127.0.0.1"
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, port), 2*time.Second)
	if err != nil {
		return 1
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := conn.Write([]byte("GET /healthz HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")); err != nil {
		return 1
	}
	var buf [64]byte
	n, _ := conn.Read(buf[:])
	if n >= 12 && strings.HasPrefix(string(buf[:n]), "HTTP/1.") && string(buf[9:12]) == "200" {
		return 0
	}
	return 1
}

func main() {
	healthcheck := flag.Bool("healthcheck", false, "probe local /healthz and exit")
	flag.Parse()

	addr := env("QINGJIAN_ADDR", ":8080")
	if *healthcheck {
		os.Exit(runHealthcheck(addr))
	}

	tlsCert := strings.TrimSpace(os.Getenv("QINGJIAN_TLS_CERT"))
	tlsKey := strings.TrimSpace(os.Getenv("QINGJIAN_TLS_KEY"))
	if (tlsCert == "") != (tlsKey == "") {
		log.Fatal("both QINGJIAN_TLS_CERT and QINGJIAN_TLS_KEY must be set to enable TLS")
	}

	adminUser := strings.TrimSpace(os.Getenv("QINGJIAN_ADMIN_USER"))
	if adminUser == "" {
		adminUser = "admin"
	}

	cfg := server.Config{
		Addr:          addr,
		DataDir:       env("QINGJIAN_DATA", "./data"),
		AdminUser:     adminUser,
		AdminPassword: os.Getenv("QINGJIAN_ADMIN_PASSWORD"),
		AllowRegister: envBoolPtr("QINGJIAN_ALLOW_REGISTER"),
		MaxUploadMB:   envInt("QINGJIAN_MAX_UPLOAD_MB", 100),
		TrustProxy:    env("QINGJIAN_TRUST_PROXY", "") == "1",
		TrashDays:     int(envInt("QINGJIAN_TRASH_DAYS", 30)),
		Version:       version,
		DrawioURL:     os.Getenv("QINGJIAN_DRAWIO_URL"),
		DrawioDir:     os.Getenv("QINGJIAN_DRAWIO_DIR"),
		ExcalidrawURL: os.Getenv("QINGJIAN_EXCALIDRAW_URL"),
		ExcalidrawDir: os.Getenv("QINGJIAN_EXCALIDRAW_DIR"),
	}

	static, err := fs.Sub(web.Dist, "dist")
	if err != nil {
		log.Fatal(err)
	}
	if _, err := fs.Stat(static, "index.html"); err != nil {
		log.Printf("warning: frontend not built (web/dist/index.html missing); only the API is served")
		static = nil
	}

	srv, err := server.New(cfg, static)
	if err != nil {
		log.Fatal(err)
	}
	defer srv.Close()

	var protos http.Protocols
	protos.SetHTTP1(true)
	protos.SetHTTP2(true)
	protos.SetUnencryptedHTTP2(true)

	hs := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		Protocols:         &protos,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       5 * time.Minute,
		IdleTimeout:       120 * time.Second,
	}
	go func() {
		log.Printf("Cairn %s listening on %s (data: %s)", version, cfg.Addr, cfg.DataDir)
		var serveErr error
		if tlsCert != "" {
			serveErr = hs.ListenAndServeTLS(tlsCert, tlsKey)
		} else {
			serveErr = hs.ListenAndServe()
		}
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			log.Fatal(serveErr)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	hs.Shutdown(ctx)
}
