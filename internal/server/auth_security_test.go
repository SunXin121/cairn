package server

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func buildTestAuthData(rpID string, flags byte, signCount uint32) []byte {
	rpHash := sha256.Sum256([]byte(rpID))
	out := make([]byte, 37)
	copy(out[:32], rpHash[:])
	out[32] = flags
	binary.BigEndian.PutUint32(out[33:37], signCount)
	return out
}

func buildTestClientData(typ, challenge, origin string) []byte {
	b, _ := json.Marshal(map[string]string{
		"type":      typ,
		"challenge": challenge,
		"origin":    origin,
	})
	return b
}

func TestWebAuthnPasskeysECDSAEd25519RSAAndCloneDetection(t *testing.T) {
	e := newEnv(t)

	// Initial /api/auth/me state
	code, me := e.do(newClient(), "GET", "/api/auth/me", nil)
	if code != 200 || me["authenticated"] != false || me["admin"] != false || me["has_passkey"] != false || me["totp_enabled"] != false || me["password_from_env"] != false {
		t.Fatalf("anon /api/auth/me: %d %v", code, me)
	}
	code, adminMe := e.do(e.admin, "GET", "/api/auth/me", nil)
	if code != 200 || adminMe["authenticated"] != true || adminMe["admin"] != true || adminMe["password_from_env"] != true {
		t.Fatalf("admin /api/auth/me: %d %v", code, adminMe)
	}

	// Passkey login before registering any credential returns 400
	if code, _ := e.do(newClient(), "POST", "/api/auth/passkeys/login/begin", nil); code != 400 {
		t.Fatalf("expected 400 when no passkeys exist, got %d", code)
	}

	tsURL, _ := url.Parse(e.ts.URL)
	rpID := tsURL.Hostname()
	origin := e.ts.URL

	type keyCase struct {
		name string
		alg  int
		cred []byte
		spki []byte
		sign func(signedData []byte) []byte
	}

	// 1. ECDSA P-256 (-7)
	ecPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ecSPKI, err := x509.MarshalPKIXPublicKey(&ecPriv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}

	// 2. Ed25519 (-8)
	edPub, edPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	edSPKI, err := x509.MarshalPKIXPublicKey(edPub)
	if err != nil {
		t.Fatal(err)
	}

	// 3. RSA 2048 (-257)
	rsaPriv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaSPKI, err := x509.MarshalPKIXPublicKey(&rsaPriv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}

	cases := []keyCase{
		{
			name: "MacBook Touch ID (ES256)",
			alg:  -7,
			cred: []byte("cred-ecdsa-p256-001"),
			spki: ecSPKI,
			sign: func(signedData []byte) []byte {
				d := sha256.Sum256(signedData)
				sig, err := ecdsa.SignASN1(rand.Reader, ecPriv, d[:])
				if err != nil {
					t.Fatal(err)
				}
				return sig
			},
		},
		{
			name: "YubiKey 5C (Ed25519)",
			alg:  -8,
			cred: []byte("cred-ed25519-002"),
			spki: edSPKI,
			sign: func(signedData []byte) []byte {
				return ed25519.Sign(edPriv, signedData)
			},
		},
		{
			name: "Windows Hello TPM (RS256)",
			alg:  -257,
			cred: []byte("cred-rsa2048-003"),
			spki: rsaSPKI,
			sign: func(signedData []byte) []byte {
				d := sha256.Sum256(signedData)
				sig, err := rsa.SignPKCS1v15(rand.Reader, rsaPriv, crypto.SHA256, d[:])
				if err != nil {
					t.Fatal(err)
				}
				return sig
			},
		},
	}

	registeredIDs := make([]string, 0, len(cases))
	for _, kc := range cases {
		code, regBegin := e.do(e.admin, "POST", "/api/auth/passkeys/register/begin", nil)
		if code != 200 {
			t.Fatalf("register/begin (%s): %d %v", kc.name, code, regBegin)
		}
		challenge := regBegin["challenge"].(string)
		authData := buildTestAuthData(rpID, 0x05, 5) // UP | UV, initial sign_count = 5
		clientData := buildTestClientData("webauthn.create", challenge, origin)

		code, regFin := e.do(e.admin, "POST", "/api/auth/passkeys/register/finish", map[string]any{
			"name":               kc.name,
			"credential_id":      base64.RawURLEncoding.EncodeToString(kc.cred),
			"public_key_spki":    base64.RawURLEncoding.EncodeToString(kc.spki),
			"alg":                kc.alg,
			"client_data_json":   base64.RawURLEncoding.EncodeToString(clientData),
			"authenticator_data": base64.RawURLEncoding.EncodeToString(authData),
			"transports":         []string{"internal", "hybrid"},
		})
		if code != 201 {
			t.Fatalf("register/finish (%s): %d %v", kc.name, code, regFin)
		}
		registeredIDs = append(registeredIDs, regFin["id"].(string))

		// Replaying consumed registration challenge must fail
		code, _ = e.do(e.admin, "POST", "/api/auth/passkeys/register/finish", map[string]any{
			"name":               kc.name + " replay",
			"credential_id":      base64.RawURLEncoding.EncodeToString(append(kc.cred, 'x')),
			"public_key_spki":    base64.RawURLEncoding.EncodeToString(kc.spki),
			"alg":                kc.alg,
			"client_data_json":   base64.RawURLEncoding.EncodeToString(clientData),
			"authenticator_data": base64.RawURLEncoding.EncodeToString(authData),
		})
		if code != 400 {
			t.Fatalf("expected 400 on replayed registration challenge, got %d", code)
		}

		// Passwordless login with this Passkey
		browser := newClient()
		code, loginBegin := e.do(browser, "POST", "/api/auth/passkeys/login/begin", nil)
		if code != 200 {
			t.Fatalf("login/begin (%s): %d %v", kc.name, code, loginBegin)
		}
		lChallenge := loginBegin["challenge"].(string)
		lAuthData := buildTestAuthData(rpID, 0x05, 6) // sign_count incremented 5 -> 6
		lClientData := buildTestClientData("webauthn.get", lChallenge, origin)
		cdHash := sha256.Sum256(lClientData)
		signed := append(append([]byte{}, lAuthData...), cdHash[:]...)
		sig := kc.sign(signed)

		code, loginFin := e.do(browser, "POST", "/api/auth/passkeys/login/finish", map[string]any{
			"credential_id":      base64.RawURLEncoding.EncodeToString(kc.cred),
			"authenticator_data": base64.RawURLEncoding.EncodeToString(lAuthData),
			"client_data_json":   base64.RawURLEncoding.EncodeToString(lClientData),
			"signature":          base64.RawURLEncoding.EncodeToString(sig),
		})
		if code != 200 || loginFin["ok"] != true {
			t.Fatalf("login/finish (%s): %d %v", kc.name, code, loginFin)
		}
		// Authenticated admin session is now active on `browser`!
		if code, meAfter := e.do(browser, "GET", "/api/auth/me", nil); code != 200 || meAfter["admin"] != true || meAfter["has_passkey"] != true {
			t.Fatalf("passkey session not authenticated (%s): %d %v", kc.name, code, meAfter)
		}
	}

	// Test bad signature rejection AND sign_count clone detection (sign_count <= 6 must be rejected!)
	kc0 := cases[0]
	attacker := newClient()
	_, lb1 := e.do(attacker, "POST", "/api/auth/passkeys/login/begin", nil)
	badAuthData := buildTestAuthData(rpID, 0x01, 7)
	badClientData := buildTestClientData("webauthn.get", lb1["challenge"].(string), origin)
	badSig := kc0.sign([]byte("wrong-payload"))
	if code, _ := e.do(attacker, "POST", "/api/auth/passkeys/login/finish", map[string]any{
		"credential_id":      base64.RawURLEncoding.EncodeToString(kc0.cred),
		"authenticator_data": base64.RawURLEncoding.EncodeToString(badAuthData),
		"client_data_json":   base64.RawURLEncoding.EncodeToString(badClientData),
		"signature":          base64.RawURLEncoding.EncodeToString(badSig),
	}); code != 401 {
		t.Fatalf("expected 401 on invalid signature, got %d", code)
	}

	// Clone detection: valid cryptographic signature, but stale sign_count = 6 (not > prevSignCount 6)
	_, lb2 := e.do(attacker, "POST", "/api/auth/passkeys/login/begin", nil)
	cloneAuthData := buildTestAuthData(rpID, 0x05, 6)
	cloneClientData := buildTestClientData("webauthn.get", lb2["challenge"].(string), origin)
	cdHash := sha256.Sum256(cloneClientData)
	cloneSig := kc0.sign(append(append([]byte{}, cloneAuthData...), cdHash[:]...))
	if code, _ := e.do(attacker, "POST", "/api/auth/passkeys/login/finish", map[string]any{
		"credential_id":      base64.RawURLEncoding.EncodeToString(kc0.cred),
		"authenticator_data": base64.RawURLEncoding.EncodeToString(cloneAuthData),
		"client_data_json":   base64.RawURLEncoding.EncodeToString(cloneClientData),
		"signature":          base64.RawURLEncoding.EncodeToString(cloneSig),
	}); code != 401 {
		t.Fatalf("expected 401 on cloned sign_count rollback, got %d", code)
	}

	// List & delete passkeys
	code, pkList := e.do(e.admin, "GET", "/api/auth/passkeys", nil)
	pks, _ := pkList["passkeys"].([]any)
	if code != 200 || len(pks) != 3 {
		t.Fatalf("list passkeys: %d %v", code, pkList)
	}
	for _, id := range registeredIDs {
		if code, _ := e.do(e.admin, "DELETE", "/api/auth/passkeys/"+id, nil); code != 200 {
			t.Fatalf("delete passkey %s: %d", id, code)
		}
	}
	if _, meEnd := e.do(newClient(), "GET", "/api/auth/me", nil); meEnd["has_passkey"] != false {
		t.Fatalf("expected has_passkey=false after deleting all passkeys: %v", meEnd)
	}
}

func TestTOTP2FARecoveryCodesSessionsPasswordChangeAndAuditLogs(t *testing.T) {
	// 1. Env-locked password rejects online password change with 400
	envLocked := newEnv(t)
	if code, res := envLocked.do(envLocked.admin, "POST", "/api/auth/password", map[string]string{
		"current_password": "pw",
		"new_password":     "new-secure-pw",
	}); code != 400 || !strings.Contains(res["error"].(string), "QINGJIAN_ADMIN_PASSWORD") {
		t.Fatalf("expected 400 env lock message, got %d %v", code, res)
	}

	// 2. DB-managed password server (no AdminPassword env)
	cfg := Config{DataDir: t.TempDir(), MaxUploadMB: 10, TrashDays: 30}
	srv, err := New(cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Set a known DB-stored password hash
	initHash, err := hashPassword("initial-pw-123")
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.setSetting("admin_password_hash", initHash); err != nil {
		t.Fatal(err)
	}
	if err := srv.initAuth(); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
	})
	e := &testEnv{t: t, srv: srv, ts: ts, admin: newClient()}
	if code, _ := e.do(e.admin, "POST", "/api/auth/login", map[string]string{"password": "initial-pw-123"}); code != 200 {
		t.Fatalf("initial login failed: %d", code)
	}
	if _, me := e.do(e.admin, "GET", "/api/auth/me", nil); me["password_from_env"] != false {
		t.Fatalf("expected password_from_env=false: %v", me)
	}

	// Second device logs in
	device2 := newClient()
	if code, _ := e.do(device2, "POST", "/api/auth/login", map[string]string{"password": "initial-pw-123"}); code != 200 {
		t.Fatalf("device2 login: %d", code)
	}
	device3 := newClient()
	if code, _ := e.do(device3, "POST", "/api/auth/login", map[string]string{"password": "initial-pw-123"}); code != 200 {
		t.Fatalf("device3 login: %d", code)
	}

	// GET /api/auth/sessions lists all 3 active sessions, marking e.admin as current
	code, sessRes := e.do(e.admin, "GET", "/api/auth/sessions", nil)
	sessions := sessRes["sessions"].([]any)
	if code != 200 || len(sessions) != 3 {
		t.Fatalf("expected 3 sessions, got %d %v", code, sessRes)
	}
	var currentCount int
	var otherID string
	for _, item := range sessions {
		sm := item.(map[string]any)
		if sm["current"] == true {
			currentCount++
		} else if otherID == "" {
			otherID = sm["id"].(string)
		}
	}
	if currentCount != 1 || otherID == "" {
		t.Fatalf("unexpected current flags: %v", sessions)
	}

	// Revoke single session -> target device loses access immediately
	if code, _ := e.do(e.admin, "DELETE", "/api/auth/sessions/"+otherID, nil); code != 200 {
		t.Fatalf("revoke session: %d", code)
	}
	// Revoke all other sessions -> device2 AND device3 are both logged out while e.admin stays 200
	if code, _ := e.do(e.admin, "POST", "/api/auth/sessions/revoke-others", nil); code != 200 {
		t.Fatalf("revoke-others: %d", code)
	}
	if code, _ := e.do(device2, "GET", "/api/repos", nil); code != 401 {
		t.Fatalf("expected device2 revoked (401), got %d", code)
	}
	if code, _ := e.do(device3, "GET", "/api/repos", nil); code != 401 {
		t.Fatalf("expected device3 revoked (401), got %d", code)
	}
	if code, _ := e.do(e.admin, "GET", "/api/repos", nil); code != 200 {
		t.Fatalf("current admin session broken after revoke-others: %d", code)
	}

	// Online Password Change -> updates hash, invalidates old password & other sessions, keeps e.admin logged in!
	device4 := newClient()
	e.do(device4, "POST", "/api/auth/login", map[string]string{"password": "initial-pw-123"})
	if code, _ := e.do(e.admin, "POST", "/api/auth/password", map[string]string{
		"current_password": "initial-pw-123",
		"new_password":     "short",
	}); code != 400 {
		t.Fatalf("expected 400 on <8 char password, got %d", code)
	}
	if code, _ := e.do(e.admin, "POST", "/api/auth/password", map[string]string{
		"current_password": "initial-pw-123",
		"new_password":     "upgraded-pw-456",
	}); code != 200 {
		t.Fatalf("online password change failed: %d", code)
	}
	if code, _ := e.do(device4, "GET", "/api/repos", nil); code != 401 {
		t.Fatalf("device4 session survived password change: %d", code)
	}
	if code, _ := e.do(e.admin, "GET", "/api/repos", nil); code != 200 {
		t.Fatalf("current browser should remain logged in with refreshed cookie: %d", code)
	}
	if code, _ := e.do(newClient(), "POST", "/api/auth/login", map[string]string{"password": "initial-pw-123"}); code != 401 {
		t.Fatalf("old password still accepted: %d", code)
	}

	// TOTP 2FA Setup + Enable + 202 Login + Recovery Code Consumption + Disable
	code, setup := e.do(e.admin, "POST", "/api/auth/totp/setup", nil)
	if code != 200 || !strings.HasPrefix(setup["otpauth_url"].(string), "otpauth://totp/Cairn:admin?secret=") {
		t.Fatalf("totp/setup: %d %v", code, setup)
	}
	secret := setup["secret"].(string)
	secretBytes, err := decodeTOTPSecret(secret)
	if err != nil {
		t.Fatal(err)
	}

	if code, _ := e.do(e.admin, "POST", "/api/auth/totp/enable", map[string]string{
		"secret": secret,
		"code":   "000000",
	}); code != 400 {
		t.Fatalf("expected 400 for wrong totp code on enable, got %d", code)
	}

	validCode := totpCodeAt(secretBytes, time.Now().Unix())
	code, enabled := e.do(e.admin, "POST", "/api/auth/totp/enable", map[string]string{
		"secret": secret,
		"code":   validCode,
	})
	if code != 200 {
		t.Fatalf("totp/enable: %d %v", code, enabled)
	}
	rawCodes := enabled["recovery_codes"].([]any)
	if len(rawCodes) != 8 {
		t.Fatalf("expected 8 recovery codes, got %v", rawCodes)
	}
	recovery0 := rawCodes[0].(string)
	if len(recovery0) != 9 || recovery0[4] != '-' {
		t.Fatalf("unexpected recovery code format: %q", recovery0)
	}

	// Step 1 of login without totp_code MUST return 202 Accepted {"totp_required": true} and NO session cookie!
	totpBrowser := newClient()
	code, step1 := e.do(totpBrowser, "POST", "/api/auth/login", map[string]string{"password": "upgraded-pw-456"})
	if code != http.StatusAccepted || step1["totp_required"] != true {
		t.Fatalf("expected 202 totp_required, got %d %v", code, step1)
	}
	if c, _ := e.do(totpBrowser, "GET", "/api/repos", nil); c != 401 {
		t.Fatalf("202 response must not issue admin cookie, got %d", c)
	}

	// Wrong totp_code -> 401
	if c, _ := e.do(totpBrowser, "POST", "/api/auth/login", map[string]string{
		"password":  "upgraded-pw-456",
		"totp_code": "000000",
	}); c != 401 {
		t.Fatalf("expected 401 on wrong totp_code, got %d", c)
	}

	// Valid totp_code -> 200
	liveCode := totpCodeAt(secretBytes, time.Now().Unix())
	if c, _ := e.do(totpBrowser, "POST", "/api/auth/login", map[string]string{
		"password":  "upgraded-pw-456",
		"totp_code": liveCode,
	}); c != 200 {
		t.Fatalf("login with valid TOTP failed: %d", c)
	}

	// Recovery code login works ONCE and is consumed
	recBrowser1 := newClient()
	if c, _ := e.do(recBrowser1, "POST", "/api/auth/login", map[string]string{
		"password":  "upgraded-pw-456",
		"totp_code": strings.ToLower(recovery0), // case-insensitive & hyphen-tolerant
	}); c != 200 {
		t.Fatalf("login with recovery code failed: %d", c)
	}
	recBrowser2 := newClient()
	if c, _ := e.do(recBrowser2, "POST", "/api/auth/login", map[string]string{
		"password":  "upgraded-pw-456",
		"totp_code": recovery0,
	}); c != 401 {
		t.Fatalf("consumed recovery code accepted twice: %d", c)
	}

	// Disable TOTP
	if c, _ := e.do(e.admin, "POST", "/api/auth/totp/disable", map[string]string{"password": "wrong"}); c != 401 {
		t.Fatalf("expected 401 disabling TOTP with wrong password, got %d", c)
	}
	if c, _ := e.do(e.admin, "POST", "/api/auth/totp/disable", map[string]string{"password": "upgraded-pw-456"}); c != 200 {
		t.Fatalf("totp/disable failed: %d", c)
	}
	if c, _ := e.do(newClient(), "POST", "/api/auth/login", map[string]string{"password": "upgraded-pw-456"}); c != 200 {
		t.Fatalf("password-only login after TOTP disable failed: %d", c)
	}

	// Toggle public_site_index via PATCH /api/settings and verify audit logs
	if c, setRes := e.do(e.admin, "PATCH", "/api/settings", map[string]any{"public_site_index": true}); c != 200 || setRes["public_site_index"] != true {
		t.Fatalf("PATCH /api/settings: %d %v", c, setRes)
	}
	code, auditRes := e.do(e.admin, "GET", "/api/audit-logs?limit=50", nil)
	logs, _ := auditRes["logs"].([]any)
	if code != 200 || len(logs) < 5 {
		t.Fatalf("GET /api/audit-logs: %d %v", code, auditRes)
	}
	rawAudit, _ := json.Marshal(logs)
	for _, action := range []string{"auth.password.change", "auth.totp.enable", "auth.totp.recovery_used", "auth.totp.disable", "settings.update"} {
		if !strings.Contains(string(rawAudit), action) {
			t.Fatalf("missing audit action %q in logs: %s", action, rawAudit)
		}
	}
}

func TestStrictAttachmentScopeBoundaryAndImmediateRevocation(t *testing.T) {
	e := newEnvWithStatic(t)

	pubImg := e.upload("architecture (1).png", "PUBLIC-PNG-DATA")
	drawSVG := e.upload("diagram.svg", "<svg>diagram</svg>")
	drawScene := e.upload("scene.excalidraw", `{"elements":[]}`)
	privImg := e.upload("top-secret.png", "PRIVATE-SECRET-DATA")
	tblPubAtt := e.upload("public-spec.pdf", "PUBLIC-ROW-PDF")
	tblPrivRowAtt := e.upload("hidden-row.pdf", "HIDDEN-ROW-PDF")
	tblHiddenColAtt := e.upload("hidden-col.pdf", "HIDDEN-COL-PDF")

	pubMD := "架构图：\n\n![arch](/files/" + pubImg + "/architecture%20(1).png)\n\n```excalidraw\n{\"scene\":\"" + drawScene + "\",\"svg\":\"" + drawSVG + "\"}\n```"
	repoID, pubDocID := e.repoWithDoc(pubMD)
	_, privDoc := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoID,
		"type":     "doc",
		"title":    "Private Doc",
		"markdown": "![sec](/files/" + privImg + "/top-secret.png)",
	})
	privDocID := privDoc["id"].(string)
	_ = privDocID

	// 1. Before sharing: ALL attachments return 403 Forbidden (Cache-Control: private, no-store) anonymously!
	anon := newClient()
	for _, id := range []string{pubImg, drawSVG, drawScene, privImg} {
		code, hdr, _ := getWithHeaders(t, anon, e.ts.URL+"/files/"+id+"/test", nil)
		if code != http.StatusForbidden || !strings.Contains(hdr.Get("Cache-Control"), "no-store") {
			t.Fatalf("expected 403 no-store for private attachment %s, got %d (%q)", id, code, hdr.Get("Cache-Control"))
		}
	}

	// Admin cookie AND Bearer mcp:read key can read files (200 OK)
	if code, raw := e.raw(e.admin, "GET", "/files/"+privImg+"/top-secret.png", nil); code != 200 || string(raw) != "PRIVATE-SECRET-DATA" {
		t.Fatalf("admin read file: %d %q", code, raw)
	}
	_, keyRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{"name": "Reader", "scopes": []string{"mcp:read"}})
	mcpKey := keyRes["token"].(string)
	code, _, body := getWithHeaders(t, anon, e.ts.URL+"/files/"+privImg+"/top-secret.png", map[string]string{
		"Authorization": "Bearer " + mcpKey,
	})
	if code != 200 || body != "PRIVATE-SECRET-DATA" {
		t.Fatalf("Bearer mcp:read file fetch failed: %d %q", code, body)
	}

	// 2. Share pubDoc (passwordless):
	_, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node",
		"target_id":   pubDocID,
		"slug":        "arch-guide",
	})
	shareToken := sh["token"].(string)

	// External Markdown agent (no cookies) fetches /s/arch-guide.md -> links contain ?share=<token> and load 200 OK!
	noCookieClient := &http.Client{}
	code, _, mdText := getWithHeaders(t, noCookieClient, e.ts.URL+"/s/arch-guide.md", nil)
	if code != 200 || !strings.Contains(mdText, "/files/"+pubImg+"/architecture%20(1).png?share="+shareToken) {
		t.Fatalf("expected ?share= in public markdown:\n%s", mdText)
	}
	if !strings.Contains(mdText, "/files/"+drawSVG+"/diagram.svg?share="+shareToken) {
		t.Fatalf("expected ?share= on converted drawing SVG in public markdown:\n%s", mdText)
	}
	if code, _, b := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+pubImg+"/architecture%20(1).png?share="+shareToken, nil); code != 200 || b != "PUBLIC-PNG-DATA" {
		t.Fatalf("stateless ?share= download failed: %d %q", code, b)
	}
	// Sibling private attachment MUST still return 403 even when passing valid ?share=<shareToken>!
	if code, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+privImg+"/top-secret.png?share="+shareToken, nil); code != 403 {
		t.Fatalf("sibling private attachment leaked via ?share=: %d", code)
	}

	// Browser visitor opens /api/s/arch-guide -> receives qj_sh_<token> cookie and loads bare /files/<svgID>/... (200 OK)!
	visitor := newClient()
	if code, _ := e.do(visitor, "GET", "/api/s/arch-guide", nil); code != 200 {
		t.Fatalf("visitor shareInfo: %d", code)
	}
	for _, id := range []string{pubImg, drawSVG, drawScene} {
		if c, _ := e.raw(visitor, "GET", "/files/"+id+"/asset", nil); c != 200 {
			t.Fatalf("visitor with share cookie failed to load shared asset %s: %d", id, c)
		}
	}
	if c, _ := e.raw(visitor, "GET", "/files/"+privImg+"/top-secret.png", nil); c != 403 {
		t.Fatalf("visitor with share cookie loaded private sibling asset: %d", c)
	}

	// 3. Password-protecting the share immediately blocks ?share= without auth cookie AND invalidates public cookie!
	e.do(e.admin, "PATCH", "/api/shares/"+shareToken, map[string]any{"password": "vip-pass"})
	if c, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+pubImg+"/a.png?share="+shareToken, nil); c != 403 {
		t.Fatalf("passworded share leaked file via ?share= without password cookie: %d", c)
	}
	if c, _ := e.raw(visitor, "GET", "/files/"+pubImg+"/a.png", nil); c != 403 {
		t.Fatalf("old public cookie unlocked passworded share file: %d", c)
	}
	// Authenticate share password -> 200 OK
	if c, _ := e.do(visitor, "POST", "/api/s/"+shareToken+"/auth", map[string]string{"password": "vip-pass"}); c != 200 {
		t.Fatalf("share auth: %d", c)
	}
	if c, _ := e.raw(visitor, "GET", "/files/"+pubImg+"/a.png", nil); c != 200 {
		t.Fatalf("authenticated share visitor could not read file: %d", c)
	}

	// 4. Disabling share immediately cuts off access (403 Forbidden)!
	e.do(e.admin, "PATCH", "/api/shares/"+shareToken, map[string]any{"enabled": false})
	if c, _ := e.raw(visitor, "GET", "/files/"+pubImg+"/a.png", nil); c != 403 {
		t.Fatalf("disabled share still served attachment: %d", c)
	}

	// 5. View-locked Bitable share: enforces both row filter AND hidden-column boundaries on /files/{id}!
	_, tblNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "table", "title": "Spec Table"})
	tblID := tblNode["id"].(string)
	_, tblData := e.do(e.admin, "GET", "/api/tables/"+tblID, nil)
	fields := tblData["fields"].([]any)
	titleFid := fields[0].(map[string]any)["id"].(string)
	views := tblData["views"].([]any)
	viewID := views[0].(map[string]any)["id"].(string)

	if opsCode, opsRes := e.do(e.admin, "POST", "/api/tables/"+tblID+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "field.create", "id": "fldstatus1", "name": "Status", "type": "text", "sort": 10},
			{"op": "field.create", "id": "fldpubatt1", "name": "PublicFile", "type": "attachment", "sort": 20},
			{"op": "field.create", "id": "fldsecatt1", "name": "SecretFile", "type": "attachment", "sort": 30},
			{
				"op": "record.create", "id": "recpub0001", "sort": 10,
				"data": map[string]any{
					titleFid:     "Published Row",
					"fldstatus1": "public",
					"fldpubatt1": []map[string]any{{"id": tblPubAtt, "name": "public-spec.pdf", "url": fileURL(tblPubAtt, "public-spec.pdf")}},
					"fldsecatt1": []map[string]any{{"id": tblHiddenColAtt, "name": "hidden-col.pdf", "url": fileURL(tblHiddenColAtt, "hidden-col.pdf")}},
				},
			},
			{
				"op": "record.create", "id": "recpriv001", "sort": 20,
				"data": map[string]any{
					titleFid:     "Draft Row",
					"fldstatus1": "draft",
					"fldpubatt1": []map[string]any{{"id": tblPrivRowAtt, "name": "hidden-row.pdf", "url": fileURL(tblPrivRowAtt, "hidden-row.pdf")}},
				},
			},
			{
				"op": "view.update", "id": viewID, "name": "Locked Grid", "type": "grid",
				"config": map[string]any{
					"hidden": []string{"fldsecatt1"},
					"filter": map[string]any{
						"conj":  "and",
						"conds": []map[string]any{{"field": "fldstatus1", "op": "is", "value": "public"}},
					},
				},
			},
		},
	}); opsCode != 200 {
		t.Fatalf("table ops failed: %d %v", opsCode, opsRes)
	}
	_, tblShare := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node",
		"target_id":   tblID,
		"view_id":     viewID,
	})
	tblTok := tblShare["token"].(string)

	if c, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+tblPubAtt+"/public-spec.pdf?share="+tblTok, nil); c != 200 {
		t.Fatalf("visible row & visible col attachment rejected: %d", c)
	}
	if c, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+tblPrivRowAtt+"/hidden-row.pdf?share="+tblTok, nil); c != 403 {
		t.Fatalf("filtered-out row attachment leaked: %d", c)
	}
	if c, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+tblHiddenColAtt+"/hidden-col.pdf?share="+tblTok, nil); c != 403 {
		t.Fatalf("hidden-column attachment leaked: %d", c)
	}

	// 6. Public Form Upload Preview Ticket (?ft=...)
	if opsCode, opsRes := e.do(e.admin, "POST", "/api/tables/"+tblID+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "view.create", "id": "vwform0001", "name": "Submit Form", "type": "form", "sort": 50, "config": map[string]any{}},
		},
	}); opsCode != 200 {
		t.Fatalf("create form view failed: %d %v", opsCode, opsRes)
	}
	_, fmPub := e.do(e.admin, "PUT", "/api/tables/"+tblID+"/views/vwform0001/form", map[string]any{"enabled": true})
	fmToken := fmPub["token"].(string)

	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw, _ := mw.CreateFormFile("file", "resume.pdf")
	fw.Write([]byte("FORM-UPLOAD-PREVIEW"))
	mw.Close()
	upReq, _ := http.NewRequest("POST", e.ts.URL+"/api/f/"+fmToken+"/upload", &mpBuf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upResp, err := noCookieClient.Do(upReq)
	if err != nil {
		t.Fatal(err)
	}
	var upBody map[string]any
	json.NewDecoder(upResp.Body).Decode(&upBody)
	upResp.Body.Close()
	if upResp.StatusCode != 201 {
		t.Fatalf("form upload: %d %v", upResp.StatusCode, upBody)
	}
	attMap := upBody["attachment"].(map[string]any)
	previewURL := attMap["url"].(string)
	formAttID := attMap["id"].(string)
	if !strings.Contains(previewURL, "?ft=") {
		t.Fatalf("expected ?ft= preview ticket on form upload URL: %q", previewURL)
	}
	if c, _, b := getWithHeaders(t, noCookieClient, e.ts.URL+previewURL, nil); c != 200 || b != "FORM-UPLOAD-PREVIEW" {
		t.Fatalf("form preview URL failed: %d %q", c, b)
	}
	if c, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+formAttID+"/resume.pdf", nil); c != 403 {
		t.Fatalf("form upload accessible without ?ft= ticket: %d", c)
	}
	if c, _, _ := getWithHeaders(t, noCookieClient, e.ts.URL+"/files/"+formAttID+"/resume.pdf?ft="+fmToken+".forged", nil); c != 403 {
		t.Fatalf("forged ?ft= ticket accepted: %d", c)
	}
}
