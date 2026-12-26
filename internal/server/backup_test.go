package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCairnEnc2MasterKDFAndHKDFStreamingEnvelope(t *testing.T) {
	sizes := []int{0, 1, 37, cairnEncChunkSize - 1, cairnEncChunkSize, cairnEncChunkSize + 1, cairnEncChunkSize*3 + 777}
	mk, err := newCairnMasterKey("correct-horse-battery-staple")
	if err != nil {
		t.Fatal(err)
	}
	cache := newCairnMasterKeyCache("correct-horse-battery-staple")

	for _, sz := range sizes {
		plain := bytes.Repeat([]byte("Cairn-AES256-GCM-HotBackup-"), sz/27+1)[:sz]
		var enc bytes.Buffer
		if err := encryptCairnStreamWithMaster(&enc, bytes.NewReader(plain), mk, cairnEncFlagGzip); err != nil {
			t.Fatalf("encrypt size=%d: %v", sz, err)
		}
		cipherBytes := enc.Bytes()
		if !bytes.HasPrefix(cipherBytes, []byte("CAIRNENC2")) {
			t.Fatalf("missing CAIRNENC2 magic header for size=%d", sz)
		}

		// Valid streaming pipe decrypt + flag check + KDF cache reuse
		pr, flags, errCh, err := openCairnDecryptStream(bytes.NewReader(cipherBytes), cache)
		if err != nil || flags != cairnEncFlagGzip {
			t.Fatalf("openCairnDecryptStream size=%d: flags=%x err=%v", sz, flags, err)
		}
		decBytes, rerr := io.ReadAll(pr)
		_ = pr.Close()
		if derr := <-errCh; derr != nil || rerr != nil {
			t.Fatalf("pipe decrypt size=%d: derr=%v rerr=%v", sz, derr, rerr)
		}
		if !bytes.Equal(decBytes, plain) {
			t.Fatalf("plaintext mismatch for size=%d", sz)
		}

		// Standalone decryptCairnStream convenience wrapper
		var dec bytes.Buffer
		if err := decryptCairnStream(&dec, bytes.NewReader(cipherBytes), "correct-horse-battery-staple"); err != nil {
			t.Fatalf("decrypt size=%d: %v", sz, err)
		}
		if !bytes.Equal(dec.Bytes(), plain) {
			t.Fatalf("standalone plaintext mismatch for size=%d", sz)
		}

		// Wrong password must fail
		var bad bytes.Buffer
		if err := decryptCairnStream(&bad, bytes.NewReader(cipherBytes), "wrong-password"); err == nil {
			t.Fatalf("wrong password succeeded for size=%d", sz)
		}

		// Truncating final EOF frame (or any tail byte) must fail
		if err := decryptCairnStream(&bad, bytes.NewReader(cipherBytes[:len(cipherBytes)-20]), "correct-horse-battery-staple"); err == nil {
			t.Fatalf("truncated stream missing EOF tag succeeded for size=%d", sz)
		}
		if err := decryptCairnStream(&bad, bytes.NewReader(cipherBytes[:len(cipherBytes)-1]), "correct-horse-battery-staple"); err == nil {
			t.Fatalf("1-byte truncated stream succeeded for size=%d", sz)
		}

		// Appending trailing byte after EOF frame must fail
		withExtra := append(slices.Clone(cipherBytes), 0x42)
		if err := decryptCairnStream(&bad, bytes.NewReader(withExtra), "correct-horse-battery-staple"); err == nil {
			t.Fatalf("trailing garbage after EOF frame succeeded for size=%d", sz)
		}

		// Tampering with flags, MasterSalt, ObjectSalt, BaseNonce (all AAD-bound) or body byte must fail
		tamperedFlags := slices.Clone(cipherBytes)
		tamperedFlags[len(cairnEncMagic)] ^= cairnEncFlagGzip
		if err := decryptCairnStream(&bad, bytes.NewReader(tamperedFlags), "correct-horse-battery-staple"); err == nil {
			t.Fatalf("tampered AAD flags byte succeeded for size=%d", sz)
		}
		tamperedHdr := slices.Clone(cipherBytes)
		tamperedHdr[len(cairnEncMagic)+5] ^= 0xff
		if err := decryptCairnStream(&bad, bytes.NewReader(tamperedHdr), "correct-horse-battery-staple"); err == nil {
			t.Fatalf("tampered header salt/nonce succeeded for size=%d", sz)
		}
		tamperedBody := slices.Clone(cipherBytes)
		tamperedBody[len(tamperedBody)-5] ^= 0x01
		if err := decryptCairnStream(&bad, bytes.NewReader(tamperedBody), "correct-horse-battery-staple"); err == nil {
			t.Fatalf("tampered ciphertext/tag succeeded for size=%d", sz)
		}
	}
}

// ---------- Mock AWS SigV4 S3 Server ----------

type mockS3Server struct {
	t         *testing.T
	accessKey string
	secretKey string
	region    string
	bucket    string

	mu      sync.Mutex
	objects map[string][]byte
	putHits int
}

func newMockS3Server(t *testing.T, accessKey, secretKey, region, bucket string) (*mockS3Server, *httptest.Server) {
	m := &mockS3Server{
		t:         t,
		accessKey: accessKey,
		secretKey: secretKey,
		region:    region,
		bucket:    bucket,
		objects:   map[string][]byte{},
	}
	ts := httptest.NewServer(http.HandlerFunc(m.serveHTTP))
	t.Cleanup(ts.Close)
	return m, ts
}

func (m *mockS3Server) verifySigV4(r *http.Request, body []byte) bool {
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return false
	}
	amzDate := r.Header.Get("X-Amz-Date")
	payloadHash := r.Header.Get("X-Amz-Content-Sha256")
	if len(amzDate) < 8 || payloadHash == "" {
		return false
	}
	sum := sha256.Sum256(body)
	if payloadHash != hex.EncodeToString(sum[:]) {
		return false
	}

	parts := map[string]string{}
	for _, seg := range strings.Split(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "), ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(seg), "=")
		if ok {
			parts[k] = v
		}
	}
	dateStamp := amzDate[:8]
	wantCred := m.accessKey + "/" + dateStamp + "/" + m.region + "/s3/aws4_request"
	if parts["Credential"] != wantCred {
		return false
	}
	signedHeaders := strings.Split(parts["SignedHeaders"], ";")
	var canonHdrs strings.Builder
	for _, sh := range signedHeaders {
		var val string
		if sh == "host" {
			val = r.Host
		} else {
			val = r.Header.Get(sh)
		}
		canonHdrs.WriteString(sh)
		canonHdrs.WriteByte(':')
		canonHdrs.WriteString(strings.TrimSpace(val))
		canonHdrs.WriteByte('\n')
	}

	escapedPath := r.URL.EscapedPath()
	if escapedPath == "" {
		escapedPath = "/"
	}
	canonicalReq := r.Method + "\n" +
		escapedPath + "\n" +
		r.URL.RawQuery + "\n" +
		canonHdrs.String() + "\n" +
		parts["SignedHeaders"] + "\n" +
		payloadHash

	scope := dateStamp + "/" + m.region + "/s3/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex(canonicalReq)

	kDate := hmacSHA256Bytes([]byte("AWS4"+m.secretKey), dateStamp)
	kRegion := hmacSHA256Bytes(kDate, m.region)
	kService := hmacSHA256Bytes(kRegion, "s3")
	kSigning := hmacSHA256Bytes(kService, "aws4_request")
	wantSig := hex.EncodeToString(hmacSHA256Bytes(kSigning, stringToSign))
	return parts["Signature"] == wantSig
}

func (m *mockS3Server) extractBucketAndKey(r *http.Request) (string, string, bool) {
	hostOnly := r.Host
	if h, _, err := net.SplitHostPort(r.Host); err == nil {
		hostOnly = h
	}
	if strings.HasPrefix(hostOnly, m.bucket+".") {
		return m.bucket, strings.TrimPrefix(r.URL.Path, "/"), true
	}
	trimmed := strings.TrimPrefix(r.URL.Path, "/")
	bkt, key, _ := strings.Cut(trimmed, "/")
	if bkt != m.bucket {
		return "", "", false
	}
	return bkt, key, true
}

func (m *mockS3Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	if !m.verifySigV4(r, body) {
		http.Error(w, "SignatureDoesNotMatch", http.StatusForbidden)
		return
	}
	_, key, ok := m.extractBucketAndKey(r)
	if !ok {
		http.Error(w, "NoSuchBucket", http.StatusNotFound)
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
		prefix := r.URL.Query().Get("prefix")
		var keys []string
		for k := range m.objects {
			if strings.HasPrefix(k, prefix) {
				keys = append(keys, k)
			}
		}
		slices.Sort(keys)
		var xb strings.Builder
		xb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>`)
		for _, k := range keys {
			xb.WriteString("<Contents><Key>")
			_ = xml.EscapeText(&xb, []byte(k))
			xb.WriteString(fmt.Sprintf("</Key><Size>%d</Size><LastModified>%s</LastModified></Contents>",
				len(m.objects[k]), time.Now().UTC().Format(time.RFC3339)))
		}
		xb.WriteString(`</ListBucketResult>`)
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(xb.String()))
		return
	}

	switch r.Method {
	case http.MethodPut:
		m.objects[key] = slices.Clone(body)
		m.putHits++
		w.WriteHeader(http.StatusOK)
	case http.MethodHead:
		data, exists := m.objects[key]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
		w.WriteHeader(http.StatusOK)
	case http.MethodGet:
		data, exists := m.objects[key]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	case http.MethodDelete:
		delete(m.objects, key)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func TestCloudBackupS3SigV4IncrementalDedupPruningAndOnlineRestore(t *testing.T) {
	mockS3, s3TS := newMockS3Server(t, "AKIA_CAIRN_TEST", "SECRET_CAIRN_SIGV4_KEY_999", "us-east-1", "cairn-vault")

	s3ListenerAddr := s3TS.Listener.Addr().String()
	vhClient := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, s3ListenerAddr)
			},
		},
	}
	vhTarget, err := newS3BackupTarget("http://s3.mock.internal", "us-east-1", "cairn-vault", "AKIA_CAIRN_TEST", "SECRET_CAIRN_SIGV4_KEY_999", false, vhClient)
	if err != nil {
		t.Fatal(err)
	}
	if err := vhTarget.Put(context.Background(), "vh-test/hello world.txt", bytes.NewReader([]byte("virtual-hosted-ok")), 17, "text/plain"); err != nil {
		t.Fatalf("virtual-hosted SigV4 PUT failed: %v", err)
	}
	if ok, err := vhTarget.Exists(context.Background(), "vh-test/hello world.txt"); err != nil || !ok {
		t.Fatalf("virtual-hosted SigV4 HEAD failed: ok=%v err=%v", ok, err)
	}
	if err := vhTarget.Delete(context.Background(), "vh-test/hello world.txt"); err != nil {
		t.Fatalf("virtual-hosted SigV4 DELETE failed: %v", err)
	}

	// Full E2E through Cairn Server HTTP API against S3 with CAIRNENC2 AES-256-GCM encryption
	e := newEnv(t)
	att1 := e.upload("diagram-1.png", "BLOB-ONE-CONTENT-11111")
	att2 := e.upload("manual-2.pdf", "BLOB-TWO-CONTENT-22222")
	repoID, doc1ID := e.repoWithDoc("# 核心知识文档\n\n![d1](/files/" + att1 + "/diagram-1.png)\n[m2](/files/" + att2 + "/manual-2.pdf)")

	code, cfgView := e.do(e.admin, "PUT", "/api/backup/config", map[string]any{
		"enabled":             true,
		"target":              "s3",
		"prefix":              "prod-backup",
		"schedule":            "daily",
		"retain_count":        2,
		"s3_endpoint":         s3TS.URL,
		"s3_region":           "us-east-1",
		"s3_bucket":           "cairn-vault",
		"s3_access_key":       "AKIA_CAIRN_TEST",
		"s3_secret_key":       "SECRET_CAIRN_SIGV4_KEY_999",
		"s3_force_path_style": true,
		"encryption_enabled":  true,
		"encryption_password": "vault-master-passphrase-2026",
	})
	if code != 200 || cfgView["has_s3_secret"] != true || cfgView["has_encryption_password"] != true {
		t.Fatalf("PUT /api/backup/config: %d %v", code, cfgView)
	}
	_, rawCfgGet := e.raw(e.admin, "GET", "/api/backup/config", nil)
	if strings.Contains(string(rawCfgGet), "SECRET_CAIRN_SIGV4_KEY_999") || strings.Contains(string(rawCfgGet), "vault-master-passphrase-2026") {
		t.Fatalf("GET /api/backup/config leaked plaintext secret: %s", rawCfgGet)
	}
	rawStored, _ := e.srv.getSetting(backupSettingKey)
	if strings.Contains(rawStored, "SECRET_CAIRN_SIGV4_KEY_999") || strings.Contains(rawStored, "vault-master-passphrase-2026") {
		t.Fatalf("settings table stored plaintext secret: %s", rawStored)
	}

	code, probeRes := e.do(e.admin, "POST", "/api/backup/test", map[string]any{})
	if code != 200 || probeRes["ok"] != true {
		t.Fatalf("POST /api/backup/test: %d %v", code, probeRes)
	}

	code, run1 := e.do(e.admin, "POST", "/api/backup/run", nil)
	if code != 200 || run1["status"] != "success" || run1["encrypted"] != true ||
		int(run1["blobs_total"].(float64)) != 2 || int(run1["blobs_uploaded"].(float64)) != 2 {
		t.Fatalf("backup run 1: %d %v", code, run1)
	}
	snap1ID := run1["snapshot_id"].(string)

	// Verify remote S3 objects use CAIRNENC2 header and skip gzip (flag=0x00) for precompressed .png
	a1Meta, _ := e.srv.loadAttachment(att1)
	pngBlobKey := remoteBlobKey("prod-backup", a1Meta.SHA256, true)
	mockS3.mu.Lock()
	for k, data := range mockS3.objects {
		if strings.HasSuffix(k, ".enc") && !bytes.HasPrefix(data, []byte("CAIRNENC2")) {
			mockS3.mu.Unlock()
			t.Fatalf("remote object %s missing CAIRNENC2 envelope", k)
		}
		if k == pngBlobKey && data[len(cairnEncMagic)] != 0 {
			mockS3.mu.Unlock()
			t.Fatalf("expected precompressed .png blob to skip redundant gzip (flag=0), got flag=%x", data[len(cairnEncMagic)])
		}
		if strings.HasSuffix(k, ".enc") && (bytes.Contains(data, []byte("核心知识文档")) || bytes.Contains(data, []byte("BLOB-ONE-CONTENT"))) {
			mockS3.mu.Unlock()
			t.Fatalf("remote encrypted object %s leaked plaintext!", k)
		}
	}
	mockS3.mu.Unlock()

	// Backup Run #2: add 1 compressible .txt attachment + 1 duplicate attachment -> uploads ONLY 1 missing blob!
	time.Sleep(5 * time.Millisecond)
	att3 := e.upload("extra-3.txt", "BLOB-THREE-INCREMENTAL-33333")
	_ = e.upload("dup-of-1.png", "BLOB-ONE-CONTENT-11111")
	_, doc2 := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoID,
		"type":     "doc",
		"title":    "第二篇增量文档",
		"markdown": "增量内容与附件 [e3](/files/" + att3 + "/extra-3.txt)",
	})
	doc2ID := doc2["id"].(string)

	code, run2 := e.do(e.admin, "POST", "/api/backup/run", nil)
	if code != 200 || int(run2["blobs_total"].(float64)) != 3 || int(run2["blobs_uploaded"].(float64)) != 1 {
		t.Fatalf("expected incremental dedup blobs_total=3, blobs_uploaded=1; got %d %v", code, run2)
	}
	snap2ID := run2["snapshot_id"].(string)

	// Verify compressible .txt blob sets CAIRNENC2 flag=cairnEncFlagGzip
	a3Meta, _ := e.srv.loadAttachment(att3)
	txtBlobKey := remoteBlobKey("prod-backup", a3Meta.SHA256, true)
	mockS3.mu.Lock()
	if data := mockS3.objects[txtBlobKey]; len(data) <= cairnEncHdrSize || data[len(cairnEncMagic)] != cairnEncFlagGzip {
		mockS3.mu.Unlock()
		t.Fatalf("expected compressible .txt blob to carry cairnEncFlagGzip, got %x", data[len(cairnEncMagic)])
	}
	mockS3.mu.Unlock()

	// Backup Run #3: no new blobs -> blobs_uploaded == 0, AND retain_count=2 prunes snap1ID!
	time.Sleep(5 * time.Millisecond)
	code, run3 := e.do(e.admin, "POST", "/api/backup/run", nil)
	if code != 200 || int(run3["blobs_total"].(float64)) != 3 || int(run3["blobs_uploaded"].(float64)) != 0 {
		t.Fatalf("expected 0 uploaded blobs on unchanged blob set; got %d %v", code, run3)
	}

	code, snapsRes := e.do(e.admin, "GET", "/api/backup/snapshots", nil)
	snaps := snapsRes["snapshots"].([]any)
	if code != 200 || len(snaps) != 2 {
		t.Fatalf("expected 2 retained snapshots, got %d %v", code, snapsRes)
	}
	for _, item := range snaps {
		if item.(map[string]any)["id"].(string) == snap1ID {
			t.Fatalf("oldest snapshot %s should have been pruned by retain_count=2", snap1ID)
		}
	}

	// Simulate disaster: delete doc2, corrupt doc1, AND delete both raw (.png) and gzipped (.txt) local blobs!
	e.do(e.admin, "DELETE", "/api/nodes/"+doc2ID, nil)
	e.do(e.admin, "DELETE", "/api/trash/node/"+doc2ID, nil)
	e.do(e.admin, "PUT", "/api/docs/"+doc1ID, map[string]any{"title": "CORRUPTED", "markdown": "WIPED OUT"})
	_ = os.Remove(e.srv.blobPath(a1Meta.SHA256))
	_ = os.Remove(e.srv.blobPath(a3Meta.SHA256))

	// Wrong encryption password MUST fail with 400 and leave live DB untouched
	if code, _ := e.do(e.admin, "POST", "/api/backup/restore", map[string]any{
		"snapshot_id":         snap2ID,
		"encryption_password": "wrong-decryption-password",
	}); code != 400 {
		t.Fatalf("expected 400 on wrong restore password, got %d", code)
	}
	if _, curDoc1 := e.do(e.admin, "GET", "/api/docs/"+doc1ID, nil); curDoc1["title"] != "CORRUPTED" {
		t.Fatalf("failed restore mutated live DB: %v", curDoc1)
	}

	// Online Hot Restore of snap2ID while server stays up!
	code, restoreRes := e.do(e.admin, "POST", "/api/backup/restore", map[string]any{
		"snapshot_id":         snap2ID,
		"encryption_password": "vault-master-passphrase-2026",
	})
	if code != 200 || restoreRes["ok"] != true || int(restoreRes["restored_blobs"].(float64)) != 2 {
		t.Fatalf("online restore failed: %d %v", code, restoreRes)
	}

	code, restoredDoc1 := e.do(e.admin, "GET", "/api/docs/"+doc1ID, nil)
	if code != 200 || !strings.Contains(restoredDoc1["markdown"].(string), "核心知识文档") {
		t.Fatalf("doc1 not restored: %d %v", code, restoredDoc1)
	}
	code, restoredDoc2 := e.do(e.admin, "GET", "/api/docs/"+doc2ID, nil)
	if code != 200 || restoredDoc2["title"] != "第二篇增量文档" {
		t.Fatalf("purged doc2 not restored: %d %v", code, restoredDoc2)
	}
	if c, b := e.raw(e.admin, "GET", "/files/"+att1+"/diagram-1.png", nil); c != 200 || string(b) != "BLOB-ONE-CONTENT-11111" {
		t.Fatalf("att1 blob not restored: %d %q", c, b)
	}
	if c, b := e.raw(e.admin, "GET", "/files/"+att3+"/extra-3.txt", nil); c != 200 || string(b) != "BLOB-THREE-INCREMENTAL-33333" {
		t.Fatalf("att3 blob not restored: %d %q", c, b)
	}
	if c, cfgAfter := e.do(e.admin, "GET", "/api/backup/config", nil); c != 200 || cfgAfter["target"] != "s3" || cfgAfter["has_s3_secret"] != true {
		t.Fatalf("backup config lost after restore: %d %v", c, cfgAfter)
	}
}

// ---------- Mock WebDAV Server ----------

type mockWebDAVServer struct {
	user string
	pass string

	headHits atomic.Int64
	mu       sync.Mutex
	dirs     map[string]bool
	files    map[string][]byte
}

func newMockWebDAVServer(t *testing.T, user, pass string) (*mockWebDAVServer, *httptest.Server) {
	m := &mockWebDAVServer{
		user:  user,
		pass:  pass,
		dirs:  map[string]bool{"": true},
		files: map[string][]byte{},
	}
	ts := httptest.NewServer(http.HandlerFunc(m.serveHTTP))
	t.Cleanup(ts.Close)
	return m, ts
}

func (m *mockWebDAVServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	u, p, ok := r.BasicAuth()
	if !ok || u != m.user || p != m.pass {
		w.Header().Set("WWW-Authenticate", `Basic realm="dav"`)
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	decodedPath, _ := url.PathUnescape(r.URL.Path)
	if !strings.HasPrefix(decodedPath, "/dav") {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	rel := strings.Trim(strings.TrimPrefix(decodedPath, "/dav"), "/")

	m.mu.Lock()
	defer m.mu.Unlock()

	switch r.Method {
	case "MKCOL":
		parent := path.Dir(rel)
		if parent == "." {
			parent = ""
		}
		if !m.dirs[parent] {
			w.WriteHeader(http.StatusConflict)
			return
		}
		if m.dirs[rel] {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		m.dirs[rel] = true
		w.WriteHeader(http.StatusCreated)

	case http.MethodPut:
		parent := path.Dir(rel)
		if parent == "." {
			parent = ""
		}
		if !m.dirs[parent] {
			w.WriteHeader(http.StatusConflict)
			return
		}
		b, _ := io.ReadAll(r.Body)
		m.files[rel] = b
		w.WriteHeader(http.StatusCreated)

	case http.MethodHead:
		m.headHits.Add(1)
		data, exists := m.files[rel]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		data, exists := m.files[rel]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)

	case http.MethodDelete:
		delete(m.files, rel)
		delete(m.dirs, rel)
		w.WriteHeader(http.StatusNoContent)

	case "PROPFIND":
		if !m.dirs[rel] {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var xb strings.Builder
		xb.WriteString(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">`)
		selfHref := "/dav/"
		if rel != "" {
			selfHref = "/dav/" + rel + "/"
		}
		xb.WriteString(`<D:response><D:href>` + selfHref + `</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)

		for d := range m.dirs {
			if d == "" || d == rel {
				continue
			}
			pDir := path.Dir(d)
			if pDir == "." {
				pDir = ""
			}
			if pDir == rel {
				xb.WriteString(`<D:response><D:href>/dav/` + d + `/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)
			}
		}
		for f, data := range m.files {
			pDir := path.Dir(f)
			if pDir == "." {
				pDir = ""
			}
			if pDir == rel {
				xb.WriteString(fmt.Sprintf(`<D:response><D:href>/dav/%s</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>%d</D:getcontentlength><D:getlastmodified>%s</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
					f, len(data), time.Now().UTC().Format(http.TimeFormat)))
			}
		}
		xb.WriteString(`</D:multistatus>`)
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(http.StatusMultiStatus)
		_, _ = w.Write([]byte(xb.String()))

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func TestCloudBackupWebDAVLocalSchedulerAndDownloadDB(t *testing.T) {
	mockDAV, davTS := newMockWebDAVServer(t, "nutstore@example.com", "app-specific-pw-888")
	e := newEnv(t)

	var mdLinks strings.Builder
	mdLinks.WriteString("# WebDAV 坚果云热备份\n\n")
	for i := 0; i < 20; i++ {
		att := e.upload(fmt.Sprintf("notes-img-%d.webp", i), fmt.Sprintf("WEBDAV-ATTACHMENT-BYTES-%d", i))
		mdLinks.WriteString(fmt.Sprintf("![img%d](/files/%s/notes-img-%d.webp)\n", i, att, i))
	}
	_, docID := e.repoWithDoc(mdLinks.String())

	code, _ := e.do(e.admin, "PUT", "/api/backup/config", map[string]any{
		"target":              "webdav",
		"prefix":              "nutstore/cairn-v2",
		"schedule":            "6h",
		"retain_count":        5,
		"webdav_url":          davTS.URL + "/dav",
		"webdav_username":     "nutstore@example.com",
		"webdav_password":     "app-specific-pw-888",
		"encryption_enabled":  true,
		"encryption_password": "webdav-e2e-password",
	})
	if code != 200 {
		t.Fatalf("save webdav config: %d", code)
	}
	if code, testRes := e.do(e.admin, "POST", "/api/backup/test", nil); code != 200 || testRes["ok"] != true {
		t.Fatalf("webdav test failed: %d %v", code, testRes)
	}

	// Initial scheduled backup uploads all 20 blobs via 16-worker pool
	ran, err := e.srv.checkScheduledBackup(context.Background(), now())
	if err != nil || !ran {
		t.Fatalf("expected scheduled backup to trigger on first due check: ran=%v err=%v", ran, err)
	}
	// Checking again 1 minute later (< 6h) must NOT trigger another backup
	ran2, err := e.srv.checkScheduledBackup(context.Background(), now()+60_000)
	if err != nil || ran2 {
		t.Fatalf("expected scheduled backup not due within 6h: ran=%v err=%v", ran2, err)
	}

	// Subsequent WebDAV backup with 0 changed blobs must seed from remote .meta.json with ZERO HEAD requests!
	mockDAV.headHits.Store(0)
	time.Sleep(5 * time.Millisecond)
	if code, incRun := e.do(e.admin, "POST", "/api/backup/run", nil); code != 200 || int(incRun["blobs_uploaded"].(float64)) != 0 {
		t.Fatalf("incremental webdav run failed: %d %v", code, incRun)
	}
	if heads := mockDAV.headHits.Load(); heads != 0 {
		t.Fatalf("expected 0 WebDAV HEAD requests on unchanged blob manifest diff, got %d", heads)
	}

	code, snapsRes := e.do(e.admin, "GET", "/api/backup/snapshots", nil)
	snaps := snapsRes["snapshots"].([]any)
	if code != 200 || len(snaps) != 2 {
		t.Fatalf("webdav snapshots: %d %v", code, snapsRes)
	}
	snapID := snaps[0].(map[string]any)["id"].(string)

	// Corrupt doc and restore from WebDAV!
	e.do(e.admin, "PUT", "/api/docs/"+docID, map[string]any{"title": "BROKEN", "markdown": "GONE"})
	if code, res := e.do(e.admin, "POST", "/api/backup/restore", map[string]any{"snapshot_id": snapID}); code != 200 || res["ok"] != true {
		t.Fatalf("webdav restore (using saved decryption password): %d %v", code, res)
	}
	if _, d := e.do(e.admin, "GET", "/api/docs/"+docID, nil); !strings.Contains(d["markdown"].(string), "坚果云热备份") {
		t.Fatalf("webdav doc not restored: %v", d)
	}

	// Local directory backup target + GET /api/backup/runs + GET /api/backup/download-db
	localBackupDir := t.TempDir()
	if code, _ := e.do(e.admin, "PUT", "/api/backup/config", map[string]any{
		"target":             "local",
		"local_dir":          localBackupDir,
		"prefix":             "nas",
		"encryption_enabled": false,
	}); code != 200 {
		t.Fatalf("save local config: %d", code)
	}
	if code, localRun := e.do(e.admin, "POST", "/api/backup/run", nil); code != 200 || localRun["status"] != "success" {
		t.Fatalf("local backup run: %d %v", code, localRun)
	}
	if code, runsRes := e.do(e.admin, "GET", "/api/backup/runs", nil); code != 200 || len(runsRes["runs"].([]any)) == 0 {
		t.Fatalf("GET /api/backup/runs: %d %v", code, runsRes)
	}

	req, _ := http.NewRequest("GET", e.ts.URL+"/api/backup/download-db", nil)
	resp, err := e.admin.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	dlBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(resp.Header.Get("Content-Disposition"), "cairn-snapshot-") {
		t.Fatalf("download-db: %d %v", resp.StatusCode, resp.Header)
	}
	dlPath := filepath.Join(t.TempDir(), "downloaded.db")
	if err := os.WriteFile(dlPath, dlBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	dlDB, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dlPath)+"?_pragma=query_only(1)")
	if err != nil {
		t.Fatal(err)
	}
	defer dlDB.Close()
	var integrity, mdCheck string
	if err := dlDB.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("downloaded DB integrity_check=%q err=%v", integrity, err)
	}
	if err := dlDB.QueryRow(`SELECT markdown FROM doc_contents WHERE node_id = ?`, docID).Scan(&mdCheck); err != nil || !strings.Contains(mdCheck, "坚果云热备份") {
		t.Fatalf("downloaded DB missing live doc content: %q (%v)", mdCheck, err)
	}
}
