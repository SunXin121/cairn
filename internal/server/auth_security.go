package server

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"database/sql"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	totpPeriodSec       = 30
	totpSecretBytes     = 20
	recoveryCodeCount   = 8
	recoveryAlphabet    = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	webauthnChallengeTT = 5 * time.Minute
)

var b32NoPad = base32.StdEncoding.WithPadding(base32.NoPadding)

// ---------- TOTP 2FA (RFC 6238 SHA-1, 6 digits, 30s) ----------

func generateTOTPSecret() (string, error) {
	raw := make([]byte, totpSecretBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return b32NoPad.EncodeToString(raw), nil
}

func decodeTOTPSecret(secret string) ([]byte, error) {
	cleaned := strings.ToUpper(strings.TrimSpace(secret))
	cleaned = strings.NewReplacer(" ", "", "-", "", "=", "").Replace(cleaned)
	if cleaned == "" {
		return nil, errors.New("empty totp secret")
	}
	raw, err := b32NoPad.DecodeString(cleaned)
	if err != nil || len(raw) < 10 {
		return nil, errors.New("invalid totp secret")
	}
	return raw, nil
}

func totpCodeAt(secretBytes []byte, unixSec int64) string {
	if unixSec < 0 {
		unixSec = 0
	}
	counter := uint64(unixSec / totpPeriodSec)
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], counter)
	mac := hmac.New(sha1.New, secretBytes)
	mac.Write(buf[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	binCode := (uint32(sum[offset]&0x7f) << 24) |
		(uint32(sum[offset+1]) << 16) |
		(uint32(sum[offset+2]) << 8) |
		uint32(sum[offset+3])
	return fmt.Sprintf("%06d", binCode%1_000_000)
}

func verifyTOTPCode(secretBase32, code string, at time.Time) bool {
	code = strings.TrimSpace(code)
	if len(code) != 6 {
		return false
	}
	for i := 0; i < 6; i++ {
		if code[i] < '0' || code[i] > '9' {
			return false
		}
	}
	raw, err := decodeTOTPSecret(secretBase32)
	if err != nil {
		return false
	}
	ts := at.Unix()
	matched := 0
	for _, delta := range []int64{-1, 0, 1} {
		cand := totpCodeAt(raw, ts+delta*totpPeriodSec)
		matched |= subtle.ConstantTimeCompare([]byte(cand), []byte(code))
	}
	return matched == 1
}

func generateRecoveryCodes() ([]string, []string, error) {
	const alphaLen = len(recoveryAlphabet)
	const limit = 256 - 256%alphaLen
	codes := make([]string, 0, recoveryCodeCount)
	hashes := make([]string, 0, recoveryCodeCount)
	buf := make([]byte, 32)
	for len(codes) < recoveryCodeCount {
		var chars [8]byte
		idx := 0
		for idx < 8 {
			if _, err := rand.Read(buf); err != nil {
				return nil, nil, err
			}
			for _, b := range buf {
				if int(b) < limit {
					chars[idx] = recoveryAlphabet[int(b)%alphaLen]
					idx++
					if idx == 8 {
						break
					}
				}
			}
		}
		raw := string(chars[:])
		formatted := raw[:4] + "-" + raw[4:]
		codes = append(codes, formatted)
		hashes = append(hashes, sha256Hex(raw))
	}
	return codes, hashes, nil
}

func normalizeRecoveryCode(code string) string {
	s := strings.ToUpper(strings.TrimSpace(code))
	return strings.NewReplacer("-", "", " ", "").Replace(s)
}

func (s *Server) userTOTPEnabled(userID string) bool {
	if s.db == nil || userID == "" {
		return false
	}
	var exists int
	err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM totp_config WHERE user_id = ?)`, userID).Scan(&exists)
	return err == nil && exists == 1
}

func (s *Server) userHasPasskeys(userID string) bool {
	if s.db == nil || userID == "" {
		return false
	}
	var exists int
	err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM passkey_credentials WHERE user_id = ?)`, userID).Scan(&exists)
	return err == nil && exists == 1
}

func (s *Server) anyActiveUserHasPasskeys() bool {
	if s.db == nil {
		return false
	}
	var exists int
	err := s.roDB().QueryRow(`SELECT EXISTS(
  SELECT 1 FROM passkey_credentials pc
  JOIN users u ON u.id = pc.user_id
  WHERE u.disabled = 0
)`).Scan(&exists)
	return err == nil && exists == 1
}

// verifyUserTOTPOrRecovery checks code against userID's active TOTP (±1 window) or consumes a matching recovery code.
func (s *Server) verifyUserTOTPOrRecovery(userID, code string) (ok bool, usedRecovery bool) {
	code = strings.TrimSpace(code)
	if code == "" || userID == "" || s.db == nil {
		return false, false
	}
	var secretEnc, rawHashes string
	err := s.roDB().QueryRow(`SELECT secret_enc, recovery_hashes FROM totp_config WHERE user_id = ?`, userID).Scan(&secretEnc, &rawHashes)
	if err != nil {
		return false, false
	}
	secret := s.decryptSharePassword(secretEnc)
	if secret != "" && verifyTOTPCode(secret, code, time.Now()) {
		return true, false
	}

	norm := normalizeRecoveryCode(code)
	if len(norm) < 8 {
		return false, false
	}
	candHash := sha256Hex(norm)
	consumed := false
	_ = s.withTx(func(tx *sql.Tx) error {
		var curRaw string
		if err := tx.QueryRow(`SELECT recovery_hashes FROM totp_config WHERE user_id = ?`, userID).Scan(&curRaw); err != nil {
			return err
		}
		var hashes []string
		_ = json.Unmarshal([]byte(curRaw), &hashes)
		matchIdx := -1
		for i, h := range hashes {
			if subtle.ConstantTimeCompare([]byte(h), []byte(candHash)) == 1 {
				matchIdx = i
			}
		}
		if matchIdx < 0 {
			return nil
		}
		next := make([]string, 0, len(hashes)-1)
		for i, h := range hashes {
			if i != matchIdx {
				next = append(next, h)
			}
		}
		nextJSON, _ := json.Marshal(next)
		if _, err := tx.Exec(`UPDATE totp_config SET recovery_hashes = ? WHERE user_id = ?`, string(nextJSON), userID); err != nil {
			return err
		}
		consumed = true
		return nil
	})
	return consumed, consumed
}

// POST /api/auth/totp/setup (requireAuth)
func (s *Server) handleTOTPSetup(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	secret, err := generateTOTPSecret()
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"secret":      secret,
		"otpauth_url": "otpauth://totp/Cairn:" + url.PathEscape(cur.Username) + "?secret=" + secret + "&issuer=Cairn",
	})
}

// POST /api/auth/totp/enable (requireAuth)
func (s *Server) handleTOTPEnable(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		Secret string `json:"secret"`
		Code   string `json:"code"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	rawSecret, err := decodeTOTPSecret(in.Secret)
	if err != nil {
		httpError(w, http.StatusBadRequest, "无效的 TOTP 密钥")
		return
	}
	normSecret := b32NoPad.EncodeToString(rawSecret)
	if !verifyTOTPCode(normSecret, in.Code, time.Now()) {
		httpError(w, http.StatusBadRequest, "两步验证码错误，请确认设备时间同步后重试")
		return
	}
	codes, hashes, err := generateRecoveryCodes()
	if err != nil {
		serverError(w, r, err)
		return
	}
	encSecret, err := s.encryptSharePassword(normSecret)
	if err != nil {
		serverError(w, r, err)
		return
	}
	hashesJSON, _ := json.Marshal(hashes)
	ts := now()
	if _, err := s.db.Exec(`INSERT INTO totp_config(user_id, secret_enc, recovery_hashes, enabled_at) VALUES(?, ?, ?, ?)
ON CONFLICT(user_id) DO UPDATE SET secret_enc = excluded.secret_enc, recovery_hashes = excluded.recovery_hashes, enabled_at = excluded.enabled_at`,
		cur.ID, encSecret, string(hashesJSON), ts); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "auth.totp.enable", cur.ID, s.clientIP(r), nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"recovery_codes": codes,
	})
}

// POST /api/auth/totp/disable (requireAuth)
func (s *Server) handleTOTPDisable(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		Password string `json:"password"`
		Code     string `json:"code"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	ip := s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}
	ur, err := s.loadUserByID(s.roDB(), cur.ID)
	if err != nil {
		httpError(w, http.StatusUnauthorized, "未登录")
		return
	}
	verified := false
	if in.Password != "" && s.verifyUserPassword(ur, in.Password) {
		verified = true
	} else if strings.TrimSpace(in.Code) != "" {
		verified, _ = s.verifyUserTOTPOrRecovery(cur.ID, in.Code)
	}
	if !verified {
		s.limiter.fail(ip)
		s.audit(cur.Username, "auth.totp.disable_fail", cur.ID, ip, nil)
		httpError(w, http.StatusUnauthorized, "账户密码或两步验证码无效")
		return
	}
	s.limiter.reset(ip)
	if _, err := s.db.Exec(`DELETE FROM totp_config WHERE user_id = ?`, cur.ID); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "auth.totp.disable", cur.ID, ip, nil)
	ok(w)
}

// ---------- WebAuthn Passkeys (Pure Go Stdlib: ECDSA P-256, Ed25519, RSA PKCS#1v1.5) ----------

type webauthnChallenge struct {
	purpose   string
	rpID      string
	origin    string
	expiresAt time.Time
}

type challengeStore struct {
	mu    sync.Mutex
	items map[string]webauthnChallenge
}

func newChallengeStore() *challengeStore {
	return &challengeStore{items: map[string]webauthnChallenge{}}
}

func normalizeB64URLKey(s string) string {
	s = strings.TrimSpace(s)
	s = strings.NewReplacer("+", "-", "/", "_").Replace(s)
	return strings.TrimRight(s, "=")
}

func decodeBase64URL(s string) ([]byte, error) {
	norm := normalizeB64URLKey(s)
	if norm == "" {
		return nil, errors.New("empty base64url")
	}
	return base64.RawURLEncoding.DecodeString(norm)
}

func (cs *challengeStore) issue(purpose, rpID, origin string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	ch := base64.RawURLEncoding.EncodeToString(raw)
	nowT := time.Now()

	cs.mu.Lock()
	defer cs.mu.Unlock()
	for k, v := range cs.items {
		if nowT.After(v.expiresAt) {
			delete(cs.items, k)
		}
	}
	if len(cs.items) >= 2048 {
		for k := range cs.items {
			delete(cs.items, k)
			if len(cs.items) < 1024 {
				break
			}
		}
	}
	cs.items[ch] = webauthnChallenge{
		purpose:   purpose,
		rpID:      rpID,
		origin:    origin,
		expiresAt: nowT.Add(webauthnChallengeTT),
	}
	return ch, nil
}

func (cs *challengeStore) consume(rawChallenge, wantPurpose, wantRPID, wantOrigin string) bool {
	if cs == nil {
		return false
	}
	key := normalizeB64URLKey(rawChallenge)
	if key == "" {
		return false
	}
	cs.mu.Lock()
	ch, exists := cs.items[key]
	if exists {
		delete(cs.items, key)
	}
	cs.mu.Unlock()
	if !exists || time.Now().After(ch.expiresAt) {
		return false
	}
	return ch.purpose == wantPurpose &&
		strings.EqualFold(ch.rpID, wantRPID) &&
		strings.EqualFold(ch.origin, wantOrigin)
}

func (s *Server) deriveRPID(r *http.Request) string {
	rawHost := r.Host
	if fh := r.Header.Get("X-Forwarded-Host"); s.cfg.TrustProxy && fh != "" {
		rawHost = fh
	}
	if idx := strings.IndexByte(rawHost, ','); idx >= 0 {
		rawHost = strings.TrimSpace(rawHost[:idx])
	}
	host := rawHost
	if h, _, err := net.SplitHostPort(rawHost); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" {
		return "localhost"
	}
	return host
}

type PasskeyInfo struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	CreatedAt  int64  `json:"created_at"`
	LastUsedAt *int64 `json:"last_used_at"`
}

type webauthnClientData struct {
	Type      string `json:"type"`
	Challenge string `json:"challenge"`
	Origin    string `json:"origin"`
}

func sanitizeTransports(in []string) []string {
	out := []string{}
	for _, t := range in {
		t = strings.TrimSpace(t)
		if t != "" && len(t) <= 32 && len(out) < 8 {
			out = append(out, t)
		}
	}
	return out
}

func validatePasskeyPublicKey(spki []byte, alg int) error {
	pub, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return fmt.Errorf("解析公钥失败: %w", err)
	}
	switch k := pub.(type) {
	case *ecdsa.PublicKey:
		if k.Curve != elliptic.P256() {
			return errors.New("仅支持 P-256 ECDSA 公钥")
		}
		if alg != 0 && alg != -7 {
			return errors.New("公钥算法与 ES256 (-7) 不匹配")
		}
	case ed25519.PublicKey:
		if len(k) != ed25519.PublicKeySize {
			return errors.New("无效的 Ed25519 公钥长度")
		}
		if alg != 0 && alg != -8 {
			return errors.New("公钥算法与 EdDSA (-8) 不匹配")
		}
	case *rsa.PublicKey:
		if k.N.BitLen() < 2048 {
			return errors.New("RSA 密钥长度不得小于 2048 位")
		}
		if alg != 0 && alg != -257 {
			return errors.New("公钥算法与 RS256 (-257) 不匹配")
		}
	default:
		return errors.New("不支持的 Passkey 公钥类型")
	}
	return nil
}

func verifyPasskeySignature(spki, authData, clientDataJSON, sig []byte) bool {
	pub, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return false
	}
	cdHash := sha256.Sum256(clientDataJSON)
	signedData := make([]byte, 0, len(authData)+len(cdHash))
	signedData = append(signedData, authData...)
	signedData = append(signedData, cdHash[:]...)

	switch k := pub.(type) {
	case *ecdsa.PublicKey:
		if k.Curve != elliptic.P256() {
			return false
		}
		digest := sha256.Sum256(signedData)
		return ecdsa.VerifyASN1(k, digest[:], sig)
	case ed25519.PublicKey:
		if len(k) != ed25519.PublicKeySize {
			return false
		}
		return ed25519.Verify(k, signedData, sig)
	case *rsa.PublicKey:
		if k.N.BitLen() < 2048 {
			return false
		}
		digest := sha256.Sum256(signedData)
		return rsa.VerifyPKCS1v15(k, crypto.SHA256, digest[:], sig) == nil
	default:
		return false
	}
}

func verifyAuthenticatorData(authData []byte, rpID string) (uint32, bool) {
	if len(authData) < 37 {
		return 0, false
	}
	wantRPHash := sha256.Sum256([]byte(rpID))
	if subtle.ConstantTimeCompare(authData[:32], wantRPHash[:]) != 1 {
		return 0, false
	}
	flags := authData[32]
	if (flags & 0x01) == 0 {
		return 0, false
	}
	signCount := binary.BigEndian.Uint32(authData[33:37])
	return signCount, true
}

// GET /api/auth/passkeys (requireAuth)
func (s *Server) listPasskeys(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	rows, err := s.roDB().Query(`SELECT id, name, created_at, last_used_at FROM passkey_credentials WHERE user_id = ? ORDER BY created_at DESC`, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	out := []PasskeyInfo{}
	for rows.Next() {
		var p PasskeyInfo
		if err := rows.Scan(&p.ID, &p.Name, &p.CreatedAt, &p.LastUsedAt); err != nil {
			serverError(w, r, err)
			return
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"passkeys": out})
}

// POST /api/auth/passkeys/register/begin (requireAuth)
func (s *Server) beginPasskeyRegister(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	rpID := s.deriveRPID(r)
	origin := s.requestOrigin(r)
	challenge, err := s.challenges.issue("register:"+cur.ID, rpID, origin)
	if err != nil {
		serverError(w, r, err)
		return
	}

	rows, err := s.roDB().Query(`SELECT credential_id, transports FROM passkey_credentials WHERE user_id = ? ORDER BY created_at DESC`, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	exclude := []map[string]any{}
	for rows.Next() {
		var credID []byte
		var rawTransports string
		if err := rows.Scan(&credID, &rawTransports); err != nil {
			serverError(w, r, err)
			return
		}
		var tr []string
		_ = json.Unmarshal([]byte(rawTransports), &tr)
		item := map[string]any{
			"type": "public-key",
			"id":   base64.RawURLEncoding.EncodeToString(credID),
		}
		if len(tr) > 0 {
			item["transports"] = tr
		}
		exclude = append(exclude, item)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"challenge": challenge,
		"rp": map[string]string{
			"id":   rpID,
			"name": "Cairn",
		},
		"user": map[string]string{
			"id":          base64.RawURLEncoding.EncodeToString([]byte(cur.ID)),
			"name":        cur.Username,
			"displayName": nonEmpty(cur.DisplayName, cur.Username),
		},
		"pubKeyCredParams": []map[string]any{
			{"type": "public-key", "alg": -7},
			{"type": "public-key", "alg": -8},
			{"type": "public-key", "alg": -257},
		},
		"timeout":     60000,
		"attestation": "none",
		"authenticatorSelection": map[string]string{
			"residentKey":      "preferred",
			"userVerification": "preferred",
		},
		"excludeCredentials": exclude,
	})
}

// POST /api/auth/passkeys/register/finish (requireAuth)
func (s *Server) finishPasskeyRegister(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		Name              string   `json:"name"`
		CredentialID      string   `json:"credential_id"`
		PublicKeySPKI     string   `json:"public_key_spki"`
		Alg               int      `json:"alg"`
		ClientDataJSON    string   `json:"client_data_json"`
		AuthenticatorData string   `json:"authenticator_data"`
		Transports        []string `json:"transports"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	credID, err1 := decodeBase64URL(in.CredentialID)
	spkiBytes, err2 := decodeBase64URL(in.PublicKeySPKI)
	clientDataBytes, err3 := decodeBase64URL(in.ClientDataJSON)
	authData, err4 := decodeBase64URL(in.AuthenticatorData)
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil || len(credID) == 0 || len(credID) > 1024 {
		httpError(w, http.StatusBadRequest, "Passkey 注册数据编码无效")
		return
	}

	var cd webauthnClientData
	if err := json.Unmarshal(clientDataBytes, &cd); err != nil {
		httpError(w, http.StatusBadRequest, "无效的 clientDataJSON")
		return
	}
	rpID := s.deriveRPID(r)
	origin := s.requestOrigin(r)
	if cd.Type != "webauthn.create" || !strings.EqualFold(cd.Origin, origin) {
		httpError(w, http.StatusBadRequest, "WebAuthn 来源或类型校验失败")
		return
	}
	if !s.challenges.consume(cd.Challenge, "register:"+cur.ID, rpID, origin) {
		httpError(w, http.StatusBadRequest, "WebAuthn 挑战已过期或无效")
		return
	}
	signCount, authOK := verifyAuthenticatorData(authData, rpID)
	if !authOK {
		httpError(w, http.StatusBadRequest, "WebAuthn 认证器数据校验失败")
		return
	}
	if err := validatePasskeyPublicKey(spkiBytes, in.Alg); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = "Passkey"
	}
	if runes := []rune(name); len(runes) > 64 {
		name = string(runes[:64])
	}
	transportsJSON, _ := json.Marshal(sanitizeTransports(in.Transports))
	id := newID()
	ts := now()
	if _, err := s.db.Exec(`INSERT INTO passkey_credentials(id, user_id, name, credential_id, public_key, sign_count, transports, created_at)
VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
		id, cur.ID, name, credID, spkiBytes, int64(signCount), string(transportsJSON), ts); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			httpError(w, http.StatusConflict, "该 Passkey 已注册")
			return
		}
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "auth.passkey.register", id, s.clientIP(r), map[string]any{"name": name})
	pk := PasskeyInfo{ID: id, Name: name, CreatedAt: ts}
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":           true,
		"id":           pk.ID,
		"name":         pk.Name,
		"created_at":   pk.CreatedAt,
		"last_used_at": pk.LastUsedAt,
		"passkey":      pk,
	})
}

// DELETE /api/auth/passkeys/{id} (requireAuth)
func (s *Server) deletePasskey(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	res, err := s.db.Exec(`DELETE FROM passkey_credentials WHERE id = ? AND user_id = ?`, id, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "Passkey 不存在")
		return
	}
	s.audit(cur.Username, "auth.passkey.delete", id, s.clientIP(r), nil)
	ok(w)
}

// POST /api/auth/passkeys/login/begin (public)
func (s *Server) beginPasskeyLogin(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	ip := s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}

	var in struct {
		Username string `json:"username"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := readJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
	}

	username := strings.TrimSpace(in.Username)
	var (
		rows *sql.Rows
		err  error
	)
	if username != "" {
		rows, err = s.roDB().Query(`SELECT pc.credential_id, pc.transports
FROM passkey_credentials pc
JOIN users u ON u.id = pc.user_id
WHERE u.username = ? AND u.disabled = 0
ORDER BY pc.created_at DESC`, username)
	} else {
		rows, err = s.roDB().Query(`SELECT pc.credential_id, pc.transports
FROM passkey_credentials pc
JOIN users u ON u.id = pc.user_id
WHERE u.disabled = 0
ORDER BY pc.created_at DESC`)
	}
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	allow := []map[string]any{}
	for rows.Next() {
		var credID []byte
		var rawTransports string
		if err := rows.Scan(&credID, &rawTransports); err != nil {
			serverError(w, r, err)
			return
		}
		var tr []string
		_ = json.Unmarshal([]byte(rawTransports), &tr)
		item := map[string]any{
			"type": "public-key",
			"id":   base64.RawURLEncoding.EncodeToString(credID),
		}
		if len(tr) > 0 {
			item["transports"] = tr
		}
		allow = append(allow, item)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	if len(allow) == 0 {
		httpError(w, http.StatusBadRequest, "尚未注册任何 Passkey")
		return
	}

	rpID := s.deriveRPID(r)
	origin := s.requestOrigin(r)
	challenge, err := s.challenges.issue("login", rpID, origin)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"challenge":        challenge,
		"rpId":             rpID,
		"timeout":          60000,
		"userVerification": "preferred",
		"allowCredentials": allow,
	})
}

// POST /api/auth/passkeys/login/finish (public)
func (s *Server) finishPasskeyLogin(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	ip := s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}

	var in struct {
		CredentialID      string `json:"credential_id"`
		AuthenticatorData string `json:"authenticator_data"`
		ClientDataJSON    string `json:"client_data_json"`
		Signature         string `json:"signature"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	credID, err1 := decodeBase64URL(in.CredentialID)
	authData, err2 := decodeBase64URL(in.AuthenticatorData)
	clientDataBytes, err3 := decodeBase64URL(in.ClientDataJSON)
	sigBytes, err4 := decodeBase64URL(in.Signature)
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil || len(credID) == 0 {
		httpError(w, http.StatusBadRequest, "Passkey 登录数据编码无效")
		return
	}

	var cd webauthnClientData
	if err := json.Unmarshal(clientDataBytes, &cd); err != nil {
		httpError(w, http.StatusBadRequest, "无效的 clientDataJSON")
		return
	}
	rpID := s.deriveRPID(r)
	origin := s.requestOrigin(r)
	if cd.Type != "webauthn.get" || !strings.EqualFold(cd.Origin, origin) {
		s.limiter.fail(ip)
		s.audit("anonymous", "auth.passkey.fail", "", ip, map[string]any{"reason": "origin_or_type_mismatch"})
		httpError(w, http.StatusUnauthorized, "Passkey 来源校验失败")
		return
	}
	if !s.challenges.consume(cd.Challenge, "login", rpID, origin) {
		s.limiter.fail(ip)
		s.audit("anonymous", "auth.passkey.fail", "", ip, map[string]any{"reason": "invalid_challenge"})
		httpError(w, http.StatusUnauthorized, "Passkey 挑战已过期或无效")
		return
	}

	newSignCount, authOK := verifyAuthenticatorData(authData, rpID)
	if !authOK {
		s.limiter.fail(ip)
		s.audit("anonymous", "auth.passkey.fail", "", ip, map[string]any{"reason": "invalid_auth_data"})
		httpError(w, http.StatusUnauthorized, "Passkey 认证器数据无效")
		return
	}

	var (
		pkID          string
		pkName        string
		spkiBytes     []byte
		prevSignCount int64
		u             User
		disabledInt   int
	)
	err := s.roDB().QueryRow(`SELECT pc.id, pc.name, pc.public_key, pc.sign_count,
  u.id, u.username, u.display_name, u.avatar, u.role, u.disabled, u.created_at, u.last_login_at
FROM passkey_credentials pc
JOIN users u ON u.id = pc.user_id
WHERE pc.credential_id = ? AND u.disabled = 0`, credID).
		Scan(&pkID, &pkName, &spkiBytes, &prevSignCount,
			&u.ID, &u.Username, &u.DisplayName, &u.Avatar, &u.Role, &disabledInt, &u.CreatedAt, &u.LastLoginAt)
	if errors.Is(err, sql.ErrNoRows) || disabledInt != 0 {
		s.limiter.fail(ip)
		s.audit("anonymous", "auth.passkey.fail", "", ip, map[string]any{"reason": "unknown_credential"})
		httpError(w, http.StatusUnauthorized, "未找到匹配的 Passkey 凭证")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	if !verifyPasskeySignature(spkiBytes, authData, clientDataBytes, sigBytes) {
		s.limiter.fail(ip)
		s.audit(u.Username, "auth.passkey.fail", pkID, ip, map[string]any{"reason": "bad_signature"})
		httpError(w, http.StatusUnauthorized, "Passkey 签名验证失败")
		return
	}

	if prevSignCount > 0 && int64(newSignCount) <= prevSignCount {
		s.limiter.fail(ip)
		s.audit(u.Username, "auth.passkey.clone_detected", pkID, ip, map[string]any{
			"prev_sign_count": prevSignCount,
			"new_sign_count":  newSignCount,
		})
		httpError(w, http.StatusUnauthorized, "检测到 Passkey 签名计数器异常（疑似克隆风险），拒绝登录")
		return
	}

	ts := now()
	nextCount := prevSignCount
	if int64(newSignCount) > nextCount {
		nextCount = int64(newSignCount)
	}
	if _, err := s.db.Exec(`UPDATE passkey_credentials SET sign_count = ?, last_used_at = ? WHERE id = ?`, nextCount, ts, pkID); err != nil {
		serverError(w, r, err)
		return
	}
	if _, err := s.db.Exec(`UPDATE users SET last_login_at = ? WHERE id = ?`, ts, u.ID); err != nil {
		serverError(w, r, err)
		return
	}
	u.LastLoginAt = &ts

	s.limiter.reset(ip)
	sid, err := s.issueSessionForUser(w, r, u.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(u.Username, "auth.passkey.login", pkID, ip, map[string]any{"name": pkName, "session_id": sid})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"user": u,
	})
}
