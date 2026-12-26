package server

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	cairnEncMagic     = "CAIRNENC2" // 9 bytes
	cairnEncFlagGzip  = byte(0x01)  // bit 0: inner plaintext stream is gzip-compressed
	cairnEncSaltSize  = 16
	cairnEncNonceSize = 12
	// Header: Magic (9B) + Flags (1B) + MasterSalt (16B) + ObjectSalt (16B) + BaseNonce (12B) = 54 bytes
	cairnEncHdrSize   = len(cairnEncMagic) + 1 + cairnEncSaltSize + cairnEncSaltSize + cairnEncNonceSize
	cairnEncChunkSize = 64 * 1024 // 64 KiB
	cairnEncPBKDF2    = 200_000
	cairnEncHKDFInfo  = "cairn-enc-v2-aes256gcm"
)

var (
	errBackupObjectNotFound = errors.New("backup object not found")
	errBackupDecryptFailed  = errors.New("备份解密失败：密码错误或加密数据已被篡改")
)

type RemoteObject struct {
	Key          string
	Size         int64
	LastModified time.Time
}

type BackupTarget interface {
	Put(ctx context.Context, key string, body io.ReadSeeker, size int64, contentType string) error
	Get(ctx context.Context, key string) (io.ReadCloser, error)
	Exists(ctx context.Context, key string) (bool, error)
	List(ctx context.Context, prefix string) ([]RemoteObject, error)
	Delete(ctx context.Context, key string) error
}

// hashedBackupTarget allows callers that already know the exact SHA-256 hex digest of body
// (such as CAS attachment blobs or freshly written snapshot files) to upload without a
// redundant full-file disk read pass.
type hashedBackupTarget interface {
	PutWithHash(ctx context.Context, key string, body io.ReadSeeker, size int64, contentType, payloadSHA256 string) error
}

func putBackupObject(ctx context.Context, target BackupTarget, key string, body io.ReadSeeker, size int64, contentType, knownSHA256 string) error {
	if ht, ok := target.(hashedBackupTarget); ok && len(knownSHA256) == 64 {
		return ht.PutWithHash(ctx, key, body, size, contentType, knownSHA256)
	}
	return target.Put(ctx, key, body, size, contentType)
}

// ---------- AES-256-GCM Master-KDF + Per-Object HKDF Streaming Envelope (CAIRNENC2) ----------

// cairnMasterKey holds a session-level 256-bit master key derived once via 200k-round PBKDF2,
// from which each object derives an isolated AES-256-GCM key via HKDF-SHA256 + fresh ObjectSalt.
type cairnMasterKey struct {
	masterSalt [cairnEncSaltSize]byte
	key        []byte
}

func newCairnMasterKey(password string) (*cairnMasterKey, error) {
	if password == "" {
		return nil, errors.New("encryption password is required")
	}
	mk := &cairnMasterKey{}
	if _, err := rand.Read(mk.masterSalt[:]); err != nil {
		return nil, err
	}
	key, err := pbkdf2.Key(sha256.New, password, mk.masterSalt[:], cairnEncPBKDF2, 32)
	if err != nil {
		return nil, err
	}
	mk.key = key
	return mk, nil
}

// cairnMasterKeyCache memoizes (MasterSalt -> 32-byte masterKey) during a multi-blob restore
// so 200k-round PBKDF2 runs once per distinct backup run instead of once per attachment blob.
type cairnMasterKeyCache struct {
	password string
	mu       sync.RWMutex
	keys     map[[cairnEncSaltSize]byte][]byte
}

func newCairnMasterKeyCache(password string) *cairnMasterKeyCache {
	return &cairnMasterKeyCache{
		password: password,
		keys:     map[[cairnEncSaltSize]byte][]byte{},
	}
}

func (c *cairnMasterKeyCache) resolve(masterSalt []byte) ([]byte, error) {
	if c == nil || c.password == "" || len(masterSalt) != cairnEncSaltSize {
		return nil, errBackupDecryptFailed
	}
	var k [cairnEncSaltSize]byte
	copy(k[:], masterSalt)

	c.mu.RLock()
	if hit, ok := c.keys[k]; ok {
		c.mu.RUnlock()
		return hit, nil
	}
	c.mu.RUnlock()

	derived, err := pbkdf2.Key(sha256.New, c.password, k[:], cairnEncPBKDF2, 32)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.keys[k] = derived
	c.mu.Unlock()
	return derived, nil
}

func deriveObjectGCM(masterKey, objectSalt []byte) (cipher.AEAD, error) {
	objKey, err := hkdf.Key(sha256.New, masterKey, objectSalt, cairnEncHKDFInfo, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(objKey)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func makeChunkNonce(baseNonce []byte, seq uint64) [cairnEncNonceSize]byte {
	var nonce [cairnEncNonceSize]byte
	copy(nonce[:], baseNonce)
	tail := binary.BigEndian.Uint64(nonce[4:12])
	binary.BigEndian.PutUint64(nonce[4:12], tail^seq)
	return nonce
}

func makeChunkAAD(hdr []byte, finalFlag byte, seq uint64) [cairnEncHdrSize + 9]byte {
	var aad [cairnEncHdrSize + 9]byte
	copy(aad[:cairnEncHdrSize], hdr)
	aad[cairnEncHdrSize] = finalFlag
	binary.BigEndian.PutUint64(aad[cairnEncHdrSize+1:], seq)
	return aad
}

// encryptCairnStreamWithMaster encrypts src into dst using CAIRNENC2 chunked AES-256-GCM:
// Header: "CAIRNENC2" (9B) + Flags (1B) + MasterSalt (16B) + ObjectSalt (16B) + BaseNonce (12B)
// Frames: [uint32 plainLen][AES-256-GCM(plain, nonce^seq, AAD(hdr||0x00||seq))] ...
// Final:  [uint32(0)][AES-256-GCM(empty, nonce^seq, AAD(hdr||0x01||seq))]
func encryptCairnStreamWithMaster(dst io.Writer, src io.Reader, mk *cairnMasterKey, flags byte) error {
	if mk == nil || len(mk.key) != 32 {
		return errors.New("valid master key is required")
	}
	var hdr [cairnEncHdrSize]byte
	copy(hdr[:len(cairnEncMagic)], cairnEncMagic)
	hdr[len(cairnEncMagic)] = flags

	mSaltOff := len(cairnEncMagic) + 1
	oSaltOff := mSaltOff + cairnEncSaltSize
	nonceOff := oSaltOff + cairnEncSaltSize

	copy(hdr[mSaltOff:oSaltOff], mk.masterSalt[:])
	objectSalt := hdr[oSaltOff:nonceOff]
	baseNonce := hdr[nonceOff:]
	if _, err := rand.Read(objectSalt); err != nil {
		return err
	}
	if _, err := rand.Read(baseNonce); err != nil {
		return err
	}

	gcm, err := deriveObjectGCM(mk.key, objectSalt)
	if err != nil {
		return err
	}

	if _, err := dst.Write(hdr[:]); err != nil {
		return err
	}

	plainBuf := make([]byte, cairnEncChunkSize)
	ctBuf := make([]byte, 0, cairnEncChunkSize+gcm.Overhead())
	var lenBuf [4]byte
	var seq uint64

	for {
		n, rerr := io.ReadFull(src, plainBuf)
		if n > 0 {
			nonce := makeChunkNonce(baseNonce, seq)
			aad := makeChunkAAD(hdr[:], 0x00, seq)
			sealed := gcm.Seal(ctBuf[:0], nonce[:], plainBuf[:n], aad[:])
			binary.BigEndian.PutUint32(lenBuf[:], uint32(n))
			if _, werr := dst.Write(lenBuf[:]); werr != nil {
				return werr
			}
			if _, werr := dst.Write(sealed); werr != nil {
				return werr
			}
			seq++
		}
		if errors.Is(rerr, io.EOF) || errors.Is(rerr, io.ErrUnexpectedEOF) {
			break
		}
		if rerr != nil {
			return rerr
		}
	}

	// Write authenticated final EOF frame (plainLen = 0, flag = 0x01) so truncation is always detected.
	eofNonce := makeChunkNonce(baseNonce, seq)
	eofAAD := makeChunkAAD(hdr[:], 0x01, seq)
	eofTag := gcm.Seal(ctBuf[:0], eofNonce[:], nil, eofAAD[:])
	binary.BigEndian.PutUint32(lenBuf[:], 0)
	if _, err := dst.Write(lenBuf[:]); err != nil {
		return err
	}
	_, err = dst.Write(eofTag)
	return err
}

func encryptCairnStream(dst io.Writer, src io.Reader, password string) error {
	mk, err := newCairnMasterKey(password)
	if err != nil {
		return err
	}
	return encryptCairnStreamWithMaster(dst, src, mk, 0)
}

func parseCairnEncHeader(src io.Reader, cache *cairnMasterKeyCache) (hdr [cairnEncHdrSize]byte, flags byte, baseNonce []byte, gcm cipher.AEAD, err error) {
	if cache == nil || cache.password == "" {
		err = errBackupDecryptFailed
		return
	}
	if _, rerr := io.ReadFull(src, hdr[:]); rerr != nil {
		err = fmt.Errorf("%w: invalid header", errBackupDecryptFailed)
		return
	}
	if string(hdr[:len(cairnEncMagic)]) != cairnEncMagic {
		err = fmt.Errorf("%w: bad magic header", errBackupDecryptFailed)
		return
	}
	flags = hdr[len(cairnEncMagic)]
	if flags&^cairnEncFlagGzip != 0 {
		err = fmt.Errorf("%w: unsupported envelope flags", errBackupDecryptFailed)
		return
	}
	mSaltOff := len(cairnEncMagic) + 1
	oSaltOff := mSaltOff + cairnEncSaltSize
	nonceOff := oSaltOff + cairnEncSaltSize

	masterKey, kerr := cache.resolve(hdr[mSaltOff:oSaltOff])
	if kerr != nil {
		err = kerr
		return
	}
	gcm, err = deriveObjectGCM(masterKey, hdr[oSaltOff:nonceOff])
	if err != nil {
		return
	}
	baseNonce = hdr[nonceOff:]
	return
}

func decryptCairnFrames(dst io.Writer, src io.Reader, hdr [cairnEncHdrSize]byte, baseNonce []byte, gcm cipher.AEAD) error {
	ctBuf := make([]byte, cairnEncChunkSize+gcm.Overhead())
	ptBuf := make([]byte, 0, cairnEncChunkSize)
	var lenBuf [4]byte
	var seq uint64

	for {
		if _, err := io.ReadFull(src, lenBuf[:]); err != nil {
			return fmt.Errorf("%w: stream truncated", errBackupDecryptFailed)
		}
		plainLen := binary.BigEndian.Uint32(lenBuf[:])
		if plainLen > cairnEncChunkSize {
			return fmt.Errorf("%w: chunk size exceeds 64KiB", errBackupDecryptFailed)
		}
		frameLen := int(plainLen) + gcm.Overhead()
		if _, err := io.ReadFull(src, ctBuf[:frameLen]); err != nil {
			return fmt.Errorf("%w: truncated chunk frame", errBackupDecryptFailed)
		}

		if plainLen == 0 {
			eofNonce := makeChunkNonce(baseNonce, seq)
			eofAAD := makeChunkAAD(hdr[:], 0x01, seq)
			if _, err := gcm.Open(ptBuf[:0], eofNonce[:], ctBuf[:frameLen], eofAAD[:]); err != nil {
				return errBackupDecryptFailed
			}
			var extra [1]byte
			if n, rerr := src.Read(extra[:]); n > 0 || (rerr != nil && !errors.Is(rerr, io.EOF)) {
				return fmt.Errorf("%w: trailing data after EOF tag", errBackupDecryptFailed)
			}
			return nil
		}

		nonce := makeChunkNonce(baseNonce, seq)
		aad := makeChunkAAD(hdr[:], 0x00, seq)
		pt, err := gcm.Open(ptBuf[:0], nonce[:], ctBuf[:frameLen], aad[:])
		if err != nil {
			return errBackupDecryptFailed
		}
		if _, err := dst.Write(pt); err != nil {
			return err
		}
		seq++
	}
}

// openCairnDecryptStream parses the CAIRNENC2 header synchronously (returning authenticated flags)
// and streams verified decrypted chunks over an in-memory io.Pipe without intermediate disk files.
func openCairnDecryptStream(src io.Reader, cache *cairnMasterKeyCache) (io.ReadCloser, byte, <-chan error, error) {
	hdr, flags, baseNonce, gcm, err := parseCairnEncHeader(src, cache)
	if err != nil {
		return nil, 0, nil, err
	}
	pr, pw := io.Pipe()
	errCh := make(chan error, 1)
	go func() {
		derr := decryptCairnFrames(pw, src, hdr, baseNonce, gcm)
		_ = pw.CloseWithError(derr)
		errCh <- derr
	}()
	return pr, flags, errCh, nil
}

// decryptCairnStream verifies and decrypts a CAIRNENC2 AES-256-GCM stream from src into dst.
func decryptCairnStream(dst io.Writer, src io.Reader, password string) error {
	hdr, _, baseNonce, gcm, err := parseCairnEncHeader(src, newCairnMasterKeyCache(password))
	if err != nil {
		return err
	}
	return decryptCairnFrames(dst, src, hdr, baseNonce, gcm)
}

func cleanObjectKey(key string) (string, error) {
	k := strings.TrimSpace(strings.ReplaceAll(key, "\\", "/"))
	k = strings.TrimPrefix(k, "/")
	if k == "" {
		return "", errors.New("empty backup object key")
	}
	for _, seg := range strings.Split(k, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("invalid backup object key %q", key)
		}
	}
	return k, nil
}

func joinBackupKey(parts ...string) string {
	var cleaned []string
	for _, p := range parts {
		p = strings.Trim(strings.ReplaceAll(strings.TrimSpace(p), "\\", "/"), "/")
		if p != "" {
			cleaned = append(cleaned, p)
		}
	}
	return strings.Join(cleaned, "/")
}

// ---------- 1. Local Filesystem Target ----------

type localBackupTarget struct {
	rootDir string
}

func newLocalBackupTarget(dir string) (*localBackupTarget, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil, errors.New("本地备份目录不能为空")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, fmt.Errorf("无法创建本地备份目录: %w", err)
	}
	return &localBackupTarget{rootDir: abs}, nil
}

func (t *localBackupTarget) resolve(key string) (string, error) {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return "", err
	}
	full := filepath.Join(t.rootDir, filepath.FromSlash(clean))
	rel, err := filepath.Rel(t.rootDir, full)
	if err != nil || strings.HasPrefix(rel, "..") {
		return "", errors.New("invalid local backup key")
	}
	return full, nil
}

func (t *localBackupTarget) Put(_ context.Context, key string, body io.ReadSeeker, _ int64, _ string) error {
	dst, err := t.resolve(key)
	if err != nil {
		return err
	}
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".put-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := io.Copy(tmp, body); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, dst)
}

func (t *localBackupTarget) Get(_ context.Context, key string) (io.ReadCloser, error) {
	dst, err := t.resolve(key)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(dst)
	if errors.Is(err, os.ErrNotExist) {
		return nil, errBackupObjectNotFound
	}
	return f, err
}

func (t *localBackupTarget) Exists(_ context.Context, key string) (bool, error) {
	dst, err := t.resolve(key)
	if err != nil {
		return false, err
	}
	st, err := os.Stat(dst)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return !st.IsDir(), nil
}

func (t *localBackupTarget) List(_ context.Context, prefix string) ([]RemoteObject, error) {
	cleanPrefix := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(prefix), "\\", "/"), "/")
	var out []RemoteObject
	err := filepath.WalkDir(t.rootDir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if d.IsDir() || strings.HasPrefix(d.Name(), ".put-") {
			return nil
		}
		rel, rerr := filepath.Rel(t.rootDir, p)
		if rerr != nil {
			return nil
		}
		slashKey := filepath.ToSlash(rel)
		if cleanPrefix != "" && !strings.HasPrefix(slashKey, cleanPrefix) {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		out = append(out, RemoteObject{
			Key:          slashKey,
			Size:         info.Size(),
			LastModified: info.ModTime(),
		})
		return nil
	})
	return out, err
}

func (t *localBackupTarget) Delete(_ context.Context, key string) error {
	dst, err := t.resolve(key)
	if err != nil {
		return err
	}
	if err := os.Remove(dst); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// ---------- 2. Pure Go S3-Compatible Target (AWS Signature V4 HMAC-SHA256) ----------

const emptySHA256Hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

type s3BackupTarget struct {
	endpoint       *url.URL
	region         string
	bucket         string
	accessKey      string
	secretKey      string
	forcePathStyle bool
	client         *http.Client
}

func newS3BackupTarget(rawEndpoint, region, bucket, accessKey, secretKey string, forcePathStyle bool, customClient *http.Client) (*s3BackupTarget, error) {
	rawEndpoint = strings.TrimSpace(rawEndpoint)
	bucket = strings.TrimSpace(bucket)
	accessKey = strings.TrimSpace(accessKey)
	secretKey = strings.TrimSpace(secretKey)
	region = strings.TrimSpace(region)
	if region == "" {
		region = "auto"
	}
	if rawEndpoint == "" {
		rawEndpoint = "https://s3." + region + ".amazonaws.com"
	} else if !strings.Contains(rawEndpoint, "://") {
		rawEndpoint = "https://" + rawEndpoint
	}
	u, err := url.Parse(rawEndpoint)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("无效的 S3 Endpoint 地址")
	}
	if bucket == "" || strings.Contains(bucket, "/") {
		return nil, errors.New("S3 Bucket 名称无效")
	}
	if accessKey == "" || secretKey == "" {
		return nil, errors.New("S3 Access Key 与 Secret Key 不能为空")
	}
	hc := customClient
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Minute}
	}
	return &s3BackupTarget{
		endpoint:       u,
		region:         region,
		bucket:         bucket,
		accessKey:      accessKey,
		secretKey:      secretKey,
		forcePathStyle: forcePathStyle,
		client:         hc,
	}, nil
}

func rfc3986Escape(s string, preserveSlash bool) string {
	var b strings.Builder
	b.Grow(len(s) + 16)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' || (preserveSlash && c == '/') {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func hmacSHA256Bytes(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(data))
	return m.Sum(nil)
}

func (t *s3BackupTarget) usePathStyle() bool {
	if t.forcePathStyle {
		return true
	}
	h := t.endpoint.Hostname()
	return net.ParseIP(h) != nil || strings.EqualFold(h, "localhost")
}

func (t *s3BackupTarget) buildURL(objectKey string, query map[string]string) *url.URL {
	basePath := strings.TrimSuffix(t.endpoint.Path, "/")
	cleanKey := strings.TrimPrefix(objectKey, "/")

	u := &url.URL{Scheme: t.endpoint.Scheme}
	var unescapedPath string
	if t.usePathStyle() {
		u.Host = t.endpoint.Host
		if cleanKey != "" {
			unescapedPath = basePath + "/" + t.bucket + "/" + cleanKey
		} else {
			unescapedPath = basePath + "/" + t.bucket
		}
	} else {
		u.Host = t.bucket + "." + t.endpoint.Host
		if cleanKey != "" {
			unescapedPath = basePath + "/" + cleanKey
		} else if basePath != "" {
			unescapedPath = basePath
		} else {
			unescapedPath = "/"
		}
	}
	if !strings.HasPrefix(unescapedPath, "/") {
		unescapedPath = "/" + unescapedPath
	}
	u.Path = unescapedPath
	u.RawPath = rfc3986Escape(unescapedPath, true)

	if len(query) > 0 {
		type kv struct{ k, v string }
		pairs := make([]kv, 0, len(query))
		for k, v := range query {
			pairs = append(pairs, kv{rfc3986Escape(k, false), rfc3986Escape(v, false)})
		}
		slices.SortFunc(pairs, func(a, b kv) int {
			if c := strings.Compare(a.k, b.k); c != 0 {
				return c
			}
			return strings.Compare(a.v, b.v)
		})
		var qb strings.Builder
		for i, p := range pairs {
			if i > 0 {
				qb.WriteByte('&')
			}
			qb.WriteString(p.k)
			qb.WriteByte('=')
			qb.WriteString(p.v)
		}
		u.RawQuery = qb.String()
	}
	return u
}

func (t *s3BackupTarget) signRequest(req *http.Request, payloadHash string, nowUTC time.Time) {
	amzDate := nowUTC.UTC().Format("20060102T150405Z")
	dateStamp := nowUTC.UTC().Format("20060102")

	req.Host = req.URL.Host
	req.Header.Set("Host", req.URL.Host)
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)

	canonicalURI := req.URL.RawPath
	if canonicalURI == "" {
		p := req.URL.Path
		if p == "" {
			p = "/"
		}
		canonicalURI = rfc3986Escape(p, true)
	}
	canonicalQuery := req.URL.RawQuery

	headerMap := map[string]string{
		"host":                 strings.TrimSpace(req.URL.Host),
		"x-amz-content-sha256": payloadHash,
		"x-amz-date":           amzDate,
	}
	if ct := strings.TrimSpace(req.Header.Get("Content-Type")); ct != "" {
		headerMap["content-type"] = ct
	}
	names := make([]string, 0, len(headerMap))
	for k := range headerMap {
		names = append(names, k)
	}
	slices.Sort(names)

	var canonHdrs strings.Builder
	for _, name := range names {
		canonHdrs.WriteString(name)
		canonHdrs.WriteByte(':')
		canonHdrs.WriteString(headerMap[name])
		canonHdrs.WriteByte('\n')
	}
	signedHeaders := strings.Join(names, ";")

	canonicalReq := req.Method + "\n" +
		canonicalURI + "\n" +
		canonicalQuery + "\n" +
		canonHdrs.String() + "\n" +
		signedHeaders + "\n" +
		payloadHash

	scope := dateStamp + "/" + t.region + "/s3/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" +
		amzDate + "\n" +
		scope + "\n" +
		sha256Hex(canonicalReq)

	kDate := hmacSHA256Bytes([]byte("AWS4"+t.secretKey), dateStamp)
	kRegion := hmacSHA256Bytes(kDate, t.region)
	kService := hmacSHA256Bytes(kRegion, "s3")
	kSigning := hmacSHA256Bytes(kService, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256Bytes(kSigning, stringToSign))

	authHeader := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		t.accessKey, scope, signedHeaders, signature)
	req.Header.Set("Authorization", authHeader)
}

func readBodySnippet(r io.Reader) string {
	b, _ := io.ReadAll(io.LimitReader(r, 1024))
	return strings.TrimSpace(string(b))
}

func (t *s3BackupTarget) Put(ctx context.Context, key string, body io.ReadSeeker, size int64, contentType string) error {
	return t.PutWithHash(ctx, key, body, size, contentType, "")
}

func (t *s3BackupTarget) PutWithHash(ctx context.Context, key string, body io.ReadSeeker, size int64, contentType, payloadSHA256 string) error {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return err
	}
	payloadHash := strings.ToLower(strings.TrimSpace(payloadSHA256))
	if len(payloadHash) != 64 {
		if _, err := body.Seek(0, io.SeekStart); err != nil {
			return err
		}
		h := sha256.New()
		n, err := io.Copy(h, body)
		if err != nil {
			return err
		}
		if size <= 0 {
			size = n
		}
		payloadHash = hex.EncodeToString(h.Sum(nil))
	}
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return err
	}

	u := t.buildURL(clean, nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), body)
	if err != nil {
		return err
	}
	req.URL = u
	req.ContentLength = size
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	t.signRequest(req, payloadHash, time.Now().UTC())

	resp, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("S3 PUT %s failed (%d): %s", clean, resp.StatusCode, readBodySnippet(resp.Body))
}

func (t *s3BackupTarget) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return nil, err
	}
	u := t.buildURL(clean, nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.URL = u
	t.signRequest(req, emptySHA256Hex, time.Now().UTC())

	resp, err := t.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusNotFound {
		resp.Body.Close()
		return nil, errBackupObjectNotFound
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp.Body, nil
	}
	msg := readBodySnippet(resp.Body)
	resp.Body.Close()
	return nil, fmt.Errorf("S3 GET %s failed (%d): %s", clean, resp.StatusCode, msg)
}

func (t *s3BackupTarget) Exists(ctx context.Context, key string) (bool, error) {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return false, err
	}
	u := t.buildURL(clean, nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, u.String(), nil)
	if err != nil {
		return false, err
	}
	req.URL = u
	t.signRequest(req, emptySHA256Hex, time.Now().UTC())

	resp, err := t.client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return false, nil
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, nil
	}
	return false, fmt.Errorf("S3 HEAD %s failed (%d)", clean, resp.StatusCode)
}

type s3ListBucketResult struct {
	IsTruncated           bool   `xml:"IsTruncated"`
	NextContinuationToken string `xml:"NextContinuationToken"`
	Contents              []struct {
		Key          string `xml:"Key"`
		Size         int64  `xml:"Size"`
		LastModified string `xml:"LastModified"`
	} `xml:"Contents"`
}

func (t *s3BackupTarget) List(ctx context.Context, prefix string) ([]RemoteObject, error) {
	cleanPrefix := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(prefix), "\\", "/"), "/")
	var out []RemoteObject
	contToken := ""

	for page := 0; page < 200; page++ {
		q := map[string]string{"list-type": "2"}
		if cleanPrefix != "" {
			q["prefix"] = cleanPrefix
		}
		if contToken != "" {
			q["continuation-token"] = contToken
		}
		u := t.buildURL("", q)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return nil, err
		}
		req.URL = u
		t.signRequest(req, emptySHA256Hex, time.Now().UTC())

		resp, err := t.client.Do(req)
		if err != nil {
			return nil, err
		}
		raw, rerr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if rerr != nil {
			return nil, rerr
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("S3 ListObjectsV2 failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
		}
		var parsed s3ListBucketResult
		if err := xml.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("S3 ListObjectsV2 XML parse error: %w", err)
		}
		for _, item := range parsed.Contents {
			lm, _ := time.Parse(time.RFC3339, strings.TrimSpace(item.LastModified))
			out = append(out, RemoteObject{
				Key:          strings.TrimPrefix(item.Key, "/"),
				Size:         item.Size,
				LastModified: lm,
			})
		}
		if !parsed.IsTruncated || parsed.NextContinuationToken == "" {
			break
		}
		contToken = parsed.NextContinuationToken
	}
	return out, nil
}

func (t *s3BackupTarget) Delete(ctx context.Context, key string) error {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return err
	}
	u := t.buildURL(clean, nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, u.String(), nil)
	if err != nil {
		return err
	}
	req.URL = u
	t.signRequest(req, emptySHA256Hex, time.Now().UTC())

	resp, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if (resp.StatusCode >= 200 && resp.StatusCode < 300) || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("S3 DELETE %s failed (%d): %s", clean, resp.StatusCode, readBodySnippet(resp.Body))
}

// ---------- 3. Pure Go WebDAV Target (Nutstore / Nextcloud / Synology / Alist) ----------

type webdavBackupTarget struct {
	baseURL  *url.URL
	username string
	password string
	client   *http.Client

	dirMu       sync.Mutex // serializes MKCOL hierarchy checks across 16-worker concurrent uploads
	mu          sync.Mutex
	ensuredDirs map[string]bool
}

func newWebDAVBackupTarget(rawURL, username, password string, customClient *http.Client) (*webdavBackupTarget, error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return nil, errors.New("WebDAV 服务器地址不能为空")
	}
	if !strings.Contains(rawURL, "://") {
		rawURL = "https://" + rawURL
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("无效的 WebDAV 服务器地址")
	}
	u.Path = strings.TrimSuffix(u.Path, "/")
	u.RawQuery = ""
	u.Fragment = ""

	hc := customClient
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Minute}
	}
	return &webdavBackupTarget{
		baseURL:     u,
		username:    strings.TrimSpace(username),
		password:    password,
		client:      hc,
		ensuredDirs: map[string]bool{},
	}, nil
}

func (t *webdavBackupTarget) objectURL(relKey string, isDir bool) string {
	var b strings.Builder
	b.WriteString(t.baseURL.Scheme)
	b.WriteString("://")
	b.WriteString(t.baseURL.Host)
	b.WriteString(rfc3986Escape(t.baseURL.Path, true))
	relKey = strings.Trim(relKey, "/")
	if relKey != "" {
		for _, seg := range strings.Split(relKey, "/") {
			b.WriteByte('/')
			b.WriteString(rfc3986Escape(seg, false))
		}
	}
	if isDir {
		b.WriteByte('/')
	}
	return b.String()
}

func (t *webdavBackupTarget) applyAuth(req *http.Request) {
	if t.username != "" || t.password != "" {
		req.SetBasicAuth(t.username, t.password)
	}
}

func (t *webdavBackupTarget) ensureDir(ctx context.Context, dirKey string) error {
	dirKey = strings.Trim(strings.ReplaceAll(dirKey, "\\", "/"), "/")
	if dirKey == "" || dirKey == "." {
		return nil
	}
	t.mu.Lock()
	if t.ensuredDirs[dirKey] {
		t.mu.Unlock()
		return nil
	}
	t.mu.Unlock()

	t.dirMu.Lock()
	defer t.dirMu.Unlock()

	parts := strings.Split(dirKey, "/")
	cur := ""
	for _, seg := range parts {
		if seg == "" {
			continue
		}
		if cur == "" {
			cur = seg
		} else {
			cur = cur + "/" + seg
		}
		t.mu.Lock()
		already := t.ensuredDirs[cur]
		t.mu.Unlock()
		if already {
			continue
		}

		req, err := http.NewRequestWithContext(ctx, "MKCOL", t.objectURL(cur, true), nil)
		if err != nil {
			return err
		}
		t.applyAuth(req)
		resp, err := t.client.Do(req)
		if err != nil {
			return err
		}
		bodyText := readBodySnippet(resp.Body)
		resp.Body.Close()

		switch resp.StatusCode {
		case http.StatusCreated, http.StatusOK, http.StatusNoContent,
			http.StatusMethodNotAllowed, http.StatusMovedPermanently, http.StatusFound:
			t.mu.Lock()
			t.ensuredDirs[cur] = true
			t.mu.Unlock()
		default:
			return fmt.Errorf("WebDAV MKCOL %s failed (%d): %s", cur, resp.StatusCode, bodyText)
		}
	}
	return nil
}

func (t *webdavBackupTarget) Put(ctx context.Context, key string, body io.ReadSeeker, size int64, contentType string) error {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return err
	}
	if dir := path.Dir(clean); dir != "" && dir != "." {
		if err := t.ensureDir(ctx, dir); err != nil {
			return err
		}
	}
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, t.objectURL(clean, false), body)
	if err != nil {
		return err
	}
	if size >= 0 {
		req.ContentLength = size
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	t.applyAuth(req)

	resp, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("WebDAV PUT %s failed (%d): %s", clean, resp.StatusCode, readBodySnippet(resp.Body))
}

func (t *webdavBackupTarget) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.objectURL(clean, false), nil)
	if err != nil {
		return nil, err
	}
	t.applyAuth(req)

	resp, err := t.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusNotFound {
		resp.Body.Close()
		return nil, errBackupObjectNotFound
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp.Body, nil
	}
	msg := readBodySnippet(resp.Body)
	resp.Body.Close()
	return nil, fmt.Errorf("WebDAV GET %s failed (%d): %s", clean, resp.StatusCode, msg)
}

func (t *webdavBackupTarget) Exists(ctx context.Context, key string) (bool, error) {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, t.objectURL(clean, false), nil)
	if err != nil {
		return false, err
	}
	t.applyAuth(req)

	resp, err := t.client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return false, nil
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, nil
	}
	return false, fmt.Errorf("WebDAV HEAD %s failed (%d)", clean, resp.StatusCode)
}

type davMultistatus struct {
	Responses []davResponse `xml:"response"`
}

type davResponse struct {
	Href     string        `xml:"href"`
	Propstat []davPropstat `xml:"propstat"`
}

type davPropstat struct {
	Status string  `xml:"status"`
	Prop   davProp `xml:"prop"`
}

type davProp struct {
	ResourceType struct {
		Collection *struct{} `xml:"collection"`
	} `xml:"resourcetype"`
	ContentLength string `xml:"getcontentlength"`
	LastModified  string `xml:"getlastmodified"`
}

func (t *webdavBackupTarget) propfindDir(ctx context.Context, dirKey string) (files []RemoteObject, subDirs []string, err error) {
	const propfindXML = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`
	req, err := http.NewRequestWithContext(ctx, "PROPFIND", t.objectURL(dirKey, true), bytes.NewReader([]byte(propfindXML)))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Depth", "1")
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")
	t.applyAuth(req)

	resp, err := t.client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	raw, rerr := io.ReadAll(resp.Body)
	resp.Body.Close()
	if rerr != nil {
		return nil, nil, rerr
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil, nil
	}
	if resp.StatusCode != http.StatusMultiStatus && (resp.StatusCode < 200 || resp.StatusCode >= 300) {
		return nil, nil, fmt.Errorf("WebDAV PROPFIND %s failed (%d): %s", dirKey, resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var ms davMultistatus
	if err := xml.Unmarshal(raw, &ms); err != nil {
		return nil, nil, fmt.Errorf("WebDAV PROPFIND XML parse error: %w", err)
	}

	basePath := strings.TrimSuffix(t.baseURL.Path, "/")
	cleanSelf := strings.Trim(dirKey, "/")

	for _, item := range ms.Responses {
		hrefPath := strings.TrimSpace(item.Href)
		if u, uerr := url.Parse(hrefPath); uerr == nil && u.Path != "" {
			hrefPath = u.Path
		}
		if decoded, derr := url.PathUnescape(hrefPath); derr == nil {
			hrefPath = decoded
		}
		if basePath != "" && strings.HasPrefix(hrefPath, basePath) {
			hrefPath = strings.TrimPrefix(hrefPath, basePath)
		}
		rel := strings.Trim(hrefPath, "/")
		if rel == "" || strings.EqualFold(rel, cleanSelf) {
			continue
		}

		isCol := strings.HasSuffix(strings.TrimSpace(item.Href), "/")
		var size int64
		var lm time.Time
		for _, ps := range item.Propstat {
			if ps.Prop.ResourceType.Collection != nil {
				isCol = true
			}
			if szStr := strings.TrimSpace(ps.Prop.ContentLength); szStr != "" {
				if v, perr := strconv.ParseInt(szStr, 10, 64); perr == nil {
					size = v
				}
			}
			if lmStr := strings.TrimSpace(ps.Prop.LastModified); lmStr != "" {
				if parsed, perr := http.ParseTime(lmStr); perr == nil {
					lm = parsed
				} else if parsed, perr := time.Parse(time.RFC1123Z, lmStr); perr == nil {
					lm = parsed
				}
			}
		}
		if isCol {
			subDirs = append(subDirs, rel)
		} else {
			files = append(files, RemoteObject{
				Key:          rel,
				Size:         size,
				LastModified: lm,
			})
		}
	}
	return files, subDirs, nil
}

func (t *webdavBackupTarget) List(ctx context.Context, prefix string) ([]RemoteObject, error) {
	cleanPrefix := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(prefix), "\\", "/"), "/")
	startDir := cleanPrefix
	if startDir != "" && !strings.HasSuffix(startDir, "/") {
		startDir = path.Dir(startDir)
		if startDir == "." {
			startDir = ""
		}
	}
	startDir = strings.Trim(startDir, "/")

	var out []RemoteObject
	visited := map[string]bool{}
	queue := []string{startDir}

	for len(queue) > 0 && len(visited) < 512 {
		cur := queue[0]
		queue = queue[1:]
		if visited[cur] {
			continue
		}
		visited[cur] = true

		files, subDirs, err := t.propfindDir(ctx, cur)
		if err != nil {
			return nil, err
		}
		for _, f := range files {
			if cleanPrefix == "" || strings.HasPrefix(f.Key, cleanPrefix) {
				out = append(out, f)
			}
		}
		for _, sd := range subDirs {
			if cleanPrefix == "" || strings.HasPrefix(sd+"/", cleanPrefix) || strings.HasPrefix(cleanPrefix, sd+"/") {
				queue = append(queue, sd)
			}
		}
	}
	return out, nil
}

func (t *webdavBackupTarget) Delete(ctx context.Context, key string) error {
	clean, err := cleanObjectKey(key)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, t.objectURL(clean, false), nil)
	if err != nil {
		return err
	}
	t.applyAuth(req)

	resp, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if (resp.StatusCode >= 200 && resp.StatusCode < 300) || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("WebDAV DELETE %s failed (%d): %s", clean, resp.StatusCode, readBodySnippet(resp.Body))
}
