package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func uploadForClient(t *testing.T, tsURL string, c *http.Client, name, content string) Attachment {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, err := mw.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	mw.Close()
	req, err := http.NewRequest("POST", tsURL+"/api/files", &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("upload %s: status=%d body=%s", name, resp.StatusCode, raw)
	}
	var att Attachment
	if err := json.NewDecoder(resp.Body).Decode(&att); err != nil {
		t.Fatal(err)
	}
	return att
}

func mcpCall(t *testing.T, tsURL, token, toolName string, args map[string]any) (int, map[string]any) {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	})
	req, err := http.NewRequest("POST", tsURL+"/mcp", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out
}

func mcpRPC(t *testing.T, tsURL, token, method string, params any) (int, map[string]any) {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  method,
		"params":  params,
	})
	req, err := http.NewRequest("POST", tsURL+"/mcp", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out
}

func openSSEStream(t *testing.T, tsURL string, c *http.Client) (<-chan string, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, "GET", tsURL+"/api/events", nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	resp, err := c.Do(req)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		cancel()
		t.Fatalf("SSE status=%d", resp.StatusCode)
	}
	ready := make(chan struct{})
	events := make(chan string, 32)
	go func() {
		defer resp.Body.Close()
		defer close(events)
		sc := bufio.NewScanner(resp.Body)
		signaled := false
		for sc.Scan() {
			line := sc.Text()
			if !signaled && strings.HasPrefix(line, ": connected") {
				signaled = true
				close(ready)
				continue
			}
			if strings.HasPrefix(line, "data: ") {
				events <- strings.TrimPrefix(line, "data: ")
			}
		}
		if !signaled {
			close(ready)
		}
	}()
	select {
	case <-ready:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("timed out waiting for SSE : connected header")
	}
	return events, cancel
}

func TestBootstrapAdminRegistrationToggleProfileTOTPAndPasskeys(t *testing.T) {
	// 1. Test generated random password banner when AdminPassword == "" and users table is empty
	var logBuf bytes.Buffer
	origOut := log.Writer()
	log.SetOutput(&logBuf)
	genSrv, err := New(Config{DataDir: t.TempDir(), AdminUser: "chief", MaxUploadMB: 10}, nil)
	log.SetOutput(origOut)
	if err != nil {
		t.Fatal(err)
	}
	genSrv.Close()
	if !strings.Contains(logBuf.String(), "Username: chief") || !strings.Contains(logBuf.String(), "Password: ") {
		t.Fatalf("expected bootstrap banner with username and generated password, got:\n%s", logBuf.String())
	}

	// 2. Test custom QINGJIAN_ADMIN_USER + QINGJIAN_ADMIN_PASSWORD & registration toggle
	e := newEnv(t, func(cfg *Config) {
		cfg.AdminUser = "root_admin"
		cfg.AdminPassword = "pw"
	})

	// Anonymous /api/auth/me
	code, anonMe := e.do(newClient(), "GET", "/api/auth/me", nil)
	if code != 200 || anonMe["authenticated"] != false || anonMe["admin"] != false ||
		anonMe["allow_register"] != false || anonMe["password_from_env"] != false || anonMe["user"] != nil {
		t.Fatalf("unexpected anon /api/auth/me: %d %v", code, anonMe)
	}

	// Logged-in bootstrap admin /api/auth/me
	code, admMe := e.do(e.admin, "GET", "/api/auth/me", nil)
	if code != 200 || admMe["authenticated"] != true || admMe["admin"] != true || admMe["password_from_env"] != true {
		t.Fatalf("unexpected admin /api/auth/me: %d %v", code, admMe)
	}
	admUser := admMe["user"].(map[string]any)
	if admUser["username"] != "root_admin" || admUser["role"] != "admin" {
		t.Fatalf("unexpected bootstrap admin user: %v", admUser)
	}

	// Registration is closed by default -> 403
	aliceClient := newClient()
	code, regDenied := e.do(aliceClient, "POST", "/api/auth/register", map[string]string{
		"username":     "alice",
		"display_name": "Alice Smith",
		"password":     "alice-pass-123",
	})
	if code != 403 || !strings.Contains(regDenied["error"].(string), "未开放注册") {
		t.Fatalf("expected 403 when registration disabled, got %d %v", code, regDenied)
	}

	// Enable registration dynamically via PATCH /api/settings
	code, setRes := e.do(e.admin, "PATCH", "/api/settings", map[string]any{"allow_register": true})
	if code != 200 || setRes["allow_register"] != true {
		t.Fatalf("PATCH /api/settings allow_register: %d %v", code, setRes)
	}
	if _, meNow := e.do(newClient(), "GET", "/api/auth/me", nil); meNow["allow_register"] != true {
		t.Fatalf("expected allow_register=true in /api/auth/me: %v", meNow)
	}
	if _, cfgRes := e.do(e.admin, "GET", "/api/config", nil); cfgRes["allow_register"] != true {
		t.Fatalf("expected allow_register=true in /api/config: %v", cfgRes)
	}

	// Validation checks on register
	if c, _ := e.do(newClient(), "POST", "/api/auth/register", map[string]string{"username": "a", "password": "valid-password"}); c != 400 {
		t.Fatalf("expected 400 on 1-char username, got %d", c)
	}
	if c, _ := e.do(newClient(), "POST", "/api/auth/register", map[string]string{"username": "bad/user", "password": "valid-password"}); c != 400 {
		t.Fatalf("expected 400 on invalid username chars, got %d", c)
	}
	if c, _ := e.do(newClient(), "POST", "/api/auth/register", map[string]string{"username": "alice", "password": "short"}); c != 400 {
		t.Fatalf("expected 400 on short password, got %d", c)
	}

	// Valid registration -> 201 + session cookie
	code, regOK := e.do(aliceClient, "POST", "/api/auth/register", map[string]string{
		"username":     "alice",
		"display_name": "Alice Smith",
		"password":     "alice-pass-123",
	})
	if code != 201 || regOK["ok"] != true {
		t.Fatalf("register alice: %d %v", code, regOK)
	}
	aliceUser := regOK["user"].(map[string]any)
	if aliceUser["username"] != "alice" || aliceUser["display_name"] != "Alice Smith" || aliceUser["role"] != "user" {
		t.Fatalf("unexpected registered user: %v", aliceUser)
	}

	// Case-insensitive duplicate username -> 409
	if c, _ := e.do(newClient(), "POST", "/api/auth/register", map[string]string{
		"username": "ALICE",
		"password": "another-password",
	}); c != 409 {
		t.Fatalf("expected 409 on case-insensitive duplicate username, got %d", c)
	}

	// Alice is NOT env-locked even though QINGJIAN_ADMIN_PASSWORD is set!
	code, aliceMe := e.do(aliceClient, "GET", "/api/auth/me", nil)
	if code != 200 || aliceMe["authenticated"] != true || aliceMe["admin"] != false || aliceMe["password_from_env"] != false {
		t.Fatalf("alice /api/auth/me: %d %v", code, aliceMe)
	}

	// PATCH /api/auth/profile
	code, profRes := e.do(aliceClient, "PATCH", "/api/auth/profile", map[string]any{
		"display_name": "Alice Wonderland",
		"avatar":       "lucide:sparkles",
	})
	if code != 200 || profRes["user"].(map[string]any)["display_name"] != "Alice Wonderland" ||
		profRes["user"].(map[string]any)["avatar"] != "lucide:sparkles" {
		t.Fatalf("PATCH /api/auth/profile: %d %v", code, profRes)
	}

	// Per-user password change: invalidates Alice's 2nd device session WITHOUT invalidating root_admin's session!
	aliceDevice2 := newClient()
	if c, _ := e.do(aliceDevice2, "POST", "/api/auth/login", map[string]string{"username": "Alice", "password": "alice-pass-123"}); c != 200 {
		t.Fatalf("alice case-insensitive login: %d", c)
	}
	if c, _ := e.do(aliceClient, "POST", "/api/auth/password", map[string]string{
		"current_password": "alice-pass-123",
		"new_password":     "alice-pass-456",
	}); c != 200 {
		t.Fatalf("alice password change failed: %d", c)
	}
	if c, _ := e.do(aliceDevice2, "GET", "/api/repos", nil); c != 401 {
		t.Fatalf("alice device2 should be revoked after password change, got %d", c)
	}
	if c, _ := e.do(e.admin, "GET", "/api/repos", nil); c != 200 {
		t.Fatalf("root_admin session must NOT be invalidated by alice's password change, got %d", c)
	}

	// Per-user TOTP: Alice enables TOTP -> root_admin still logs in without TOTP!
	_, totpSetup := e.do(aliceClient, "POST", "/api/auth/totp/setup", nil)
	secret := totpSetup["secret"].(string)
	secBytes, _ := decodeTOTPSecret(secret)
	if c, _ := e.do(aliceClient, "POST", "/api/auth/totp/enable", map[string]string{
		"secret": secret,
		"code":   totpCodeAt(secBytes, time.Now().Unix()),
	}); c != 200 {
		t.Fatalf("alice totp enable failed: %d", c)
	}
	if c, step1 := e.do(newClient(), "POST", "/api/auth/login", map[string]string{"username": "alice", "password": "alice-pass-456"}); c != 202 || step1["totp_required"] != true {
		t.Fatalf("expected 202 totp_required for alice, got %d %v", c, step1)
	}
	if c, _ := e.do(newClient(), "POST", "/api/auth/login", map[string]string{"username": "root_admin", "password": "pw"}); c != 200 {
		t.Fatalf("root_admin should not require alice's TOTP, got %d", c)
	}

	// Per-user Passkey: Alice registers a Passkey -> logs in as Alice (not admin!)
	tsURL, _ := url.Parse(e.ts.URL)
	rpID := tsURL.Hostname()
	ecPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ecSPKI, _ := x509.MarshalPKIXPublicKey(&ecPriv.PublicKey)
	credID := []byte("alice-passkey-cred-001")

	_, regBegin := e.do(aliceClient, "POST", "/api/auth/passkeys/register/begin", nil)
	ch := regBegin["challenge"].(string)
	authData := buildTestAuthData(rpID, 0x05, 1)
	clientData := buildTestClientData("webauthn.create", ch, e.ts.URL)
	if c, _ := e.do(aliceClient, "POST", "/api/auth/passkeys/register/finish", map[string]any{
		"name":               "Alice MacBook",
		"credential_id":      base64.RawURLEncoding.EncodeToString(credID),
		"public_key_spki":    base64.RawURLEncoding.EncodeToString(ecSPKI),
		"alg":                -7,
		"client_data_json":   base64.RawURLEncoding.EncodeToString(clientData),
		"authenticator_data": base64.RawURLEncoding.EncodeToString(authData),
	}); c != 201 {
		t.Fatalf("alice passkey register failed: %d", c)
	}
	// root_admin has_passkey is still false, while logged-out has_passkey is true!
	if _, admMe2 := e.do(e.admin, "GET", "/api/auth/me", nil); admMe2["has_passkey"] != false {
		t.Fatalf("root_admin should have has_passkey=false: %v", admMe2)
	}
	if _, anonMe2 := e.do(newClient(), "GET", "/api/auth/me", nil); anonMe2["has_passkey"] != true {
		t.Fatalf("logged-out /api/auth/me should show has_passkey=true when alice has passkey: %v", anonMe2)
	}

	pkBrowser := newClient()
	code, lb := e.do(pkBrowser, "POST", "/api/auth/passkeys/login/begin", map[string]string{"username": "alice"})
	if code != 200 {
		t.Fatalf("passkey login/begin with username: %d %v", code, lb)
	}
	lAuthData := buildTestAuthData(rpID, 0x05, 2)
	lClientData := buildTestClientData("webauthn.get", lb["challenge"].(string), e.ts.URL)
	cdHash := sha256.Sum256(lClientData)
	digest := sha256.Sum256(append(append([]byte{}, lAuthData...), cdHash[:]...))
	sig, _ := ecdsa.SignASN1(rand.Reader, ecPriv, digest[:])
	code, lf := e.do(pkBrowser, "POST", "/api/auth/passkeys/login/finish", map[string]any{
		"credential_id":      base64.RawURLEncoding.EncodeToString(credID),
		"authenticator_data": base64.RawURLEncoding.EncodeToString(lAuthData),
		"client_data_json":   base64.RawURLEncoding.EncodeToString(lClientData),
		"signature":          base64.RawURLEncoding.EncodeToString(sig),
	})
	if code != 200 || lf["user"].(map[string]any)["username"] != "alice" {
		t.Fatalf("expected passkey login to authenticate alice, got %d %v", code, lf)
	}

	// Env-configured QINGJIAN_ALLOW_REGISTER=true works out of the box on fresh DB
	allowTrue := true
	srvRegEnv, err := New(Config{DataDir: t.TempDir(), AdminPassword: "pw", AllowRegister: &allowTrue, MaxUploadMB: 10}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tsRegEnv := httptest.NewServer(srvRegEnv.Handler())
	defer func() {
		tsRegEnv.Close()
		srvRegEnv.Close()
	}()
	e2 := &testEnv{t: t, srv: srvRegEnv, ts: tsRegEnv, admin: newClient()}
	if c, _ := e2.do(newClient(), "POST", "/api/auth/register", map[string]string{
		"username": "env_user",
		"password": "env-user-pw-123",
	}); c != 201 {
		t.Fatalf("expected 201 when AllowRegister=true via Config, got %d", c)
	}
}

func TestStrictMultiUserWorkspaceIsolationAcrossAllResourcesAndSSE(t *testing.T) {
	allowReg := true
	e := newEnv(t, func(cfg *Config) {
		cfg.AllowRegister = &allowReg
	})

	alice := newClient()
	if c, _ := e.do(alice, "POST", "/api/auth/register", map[string]string{"username": "alice", "password": "alice-password"}); c != 201 {
		t.Fatalf("register alice: %d", c)
	}
	bob := newClient()
	if c, _ := e.do(bob, "POST", "/api/auth/register", map[string]string{"username": "bob", "password": "bob-password"}); c != 201 {
		t.Fatalf("register bob: %d", c)
	}

	// Alice sets up her workspace: Repo, Docs, Attachment, Table, Pin, Template, Share, Trash, MCP/Clipper Key
	_, repoARes := e.do(alice, "POST", "/api/repos", map[string]string{"name": "Alice Vault"})
	repoA := repoARes["id"].(string)
	attA := uploadForClient(t, e.ts.URL, alice, "alice-secret.txt", "ALICE-TOP-SECRET-ATTACHMENT")

	_, docARes := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoA,
		"type":     "doc",
		"title":    "Alice Confidential",
		"tags":     []string{"alice-only"},
		"markdown": "QuantumSecretKeyword ![f](" + attA.URL + ")",
	})
	docA := docARes["id"].(string)
	e.do(alice, "PUT", "/api/docs/"+docA, map[string]any{
		"markdown": "QuantumSecretKeyword v2 ![f](" + attA.URL + ")",
		"snapshot": true,
	})
	_, versRaw := e.raw(alice, "GET", "/api/docs/"+docA+"/versions", nil)
	var versA []Version
	_ = json.Unmarshal(versRaw, &versA)
	if len(versA) == 0 {
		t.Fatal("expected at least 1 version on docA")
	}

	_, tblARes := e.do(alice, "POST", "/api/nodes", map[string]any{"repo_id": repoA, "type": "table", "title": "Alice Revenue"})
	tblA := tblARes["id"].(string)
	_, tblAData := e.do(alice, "GET", "/api/tables/"+tblA, nil)
	tblAPrimary := tblAData["fields"].([]any)[0].(map[string]any)["id"].(string)
	e.do(alice, "POST", "/api/tables/"+tblA+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "record.create", "id": "recalice01", "sort": 10, "data": map[string]any{tblAPrimary: "AliceBitableRowSecret"}},
		},
	})
	e.srv.indexPending(now() + tableIndexDelay.Milliseconds() + 1)

	e.do(alice, "PUT", "/api/pins/"+docA, nil)
	_, tplPersonalA := e.do(alice, "POST", "/api/templates", map[string]any{
		"kind":    "doc",
		"title":   "Alice Personal Template",
		"payload": map[string]any{"markdown": "Alice template body"},
	})
	tplAID := tplPersonalA["id"].(string)
	_, tplRepoA := e.do(alice, "POST", "/api/templates", map[string]any{
		"repo_id": repoA,
		"kind":    "doc",
		"title":   "Alice Repo Template",
		"payload": map[string]any{"markdown": "Alice repo template"},
	})
	tplARepoID := tplRepoA["id"].(string)

	_, shareA := e.do(alice, "POST", "/api/shares", map[string]any{
		"target_type": "node",
		"target_id":   docA,
		"password":    "alice-share-pw",
	})
	shareATok := shareA["token"].(string)

	// Alice trashes a doc and a second repo
	_, trashDocARes := e.do(alice, "POST", "/api/nodes", map[string]any{"repo_id": repoA, "type": "doc", "title": "Alice Trashed Doc"})
	trashDocA := trashDocARes["id"].(string)
	e.do(alice, "DELETE", "/api/nodes/"+trashDocA, nil)
	_, trashRepoARes := e.do(alice, "POST", "/api/repos", map[string]string{"name": "Alice Trashed Repo"})
	trashRepoA := trashRepoARes["id"].(string)
	e.do(alice, "DELETE", "/api/repos/"+trashRepoA, nil)

	_, mcpARes := e.do(alice, "POST", "/api/mcp/keys", map[string]any{
		"name":   "Alice Key",
		"scopes": []string{"mcp:read", "mcp:write", "mcp:trash", "clipper:write"},
	})
	keyA := mcpARes["token"].(string)
	grantAID := mcpARes["grant"].(map[string]any)["id"].(string)

	// Bob sets up his workspace and attempts cross-tenant references to Alice's IDs
	_, repoBRes := e.do(bob, "POST", "/api/repos", map[string]string{"name": "Bob Workspace"})
	repoB := repoBRes["id"].(string)
	_, docBRes := e.do(bob, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoB,
		"type":     "doc",
		"title":    "Bob Sneaky Doc",
		"markdown": "Link to Alice: [sneak](/r/" + repoA + "/d/" + docA + ")\n\n```table\n{\"table\":\"" + tblA + "\"}\n```",
	})
	docB := docBRes["id"].(string)
	_, tblBRes := e.do(bob, "POST", "/api/nodes", map[string]any{"repo_id": repoB, "type": "table", "title": "Bob Table"})
	tblB := tblBRes["id"].(string)
	_, trashDocBRes := e.do(bob, "POST", "/api/nodes", map[string]any{"repo_id": repoB, "type": "doc", "title": "Bob Trashed Doc"})
	trashDocB := trashDocBRes["id"].(string)
	e.do(bob, "DELETE", "/api/nodes/"+trashDocB, nil)

	_, mcpBRes := e.do(bob, "POST", "/api/mcp/keys", map[string]any{
		"name":   "Bob Key",
		"scopes": []string{"mcp:read", "mcp:write", "mcp:trash", "clipper:write"},
	})
	keyB := mcpBRes["token"].(string)

	// --- Verify Repo, Doc, Version, Node Move & Export Isolation ---
	_, bobReposRaw := e.raw(bob, "GET", "/api/repos", nil)
	if strings.Contains(string(bobReposRaw), repoA) || !strings.Contains(string(bobReposRaw), repoB) {
		t.Fatalf("bob repos leaked alice's repo: %s", bobReposRaw)
	}
	for _, ep := range []string{
		"/api/repos/" + repoA,
		"/api/repos/" + repoA + "/tree",
		"/api/repos/" + repoA + "/export",
		"/api/repos/" + repoA + "/members",
		"/api/docs/" + docA,
		"/api/docs/" + docA + "/export",
		"/api/docs/" + docA + "/versions",
		"/api/nodes/" + docA + "/backlinks",
		"/api/tables/" + tblA,
		"/api/tables/" + tblA + "/records/recalice01/history",
		"/api/templates/" + tplAID,
		"/api/templates/" + tplARepoID,
	} {
		if c, _ := e.raw(bob, "GET", ep, nil); c != 404 {
			t.Fatalf("expected 404 for bob on GET %s, got %d", ep, c)
		}
	}
	if c, _ := e.do(bob, "PUT", "/api/docs/"+docA, map[string]any{"markdown": "hacked"}); c != 404 {
		t.Fatalf("expected 404 for bob saving docA, got %d", c)
	}
	if c, _ := e.do(bob, "POST", "/api/nodes/"+docB+"/move", map[string]any{"repo_id": repoA}); c != 404 {
		t.Fatalf("expected 404 moving bob's doc into alice's repo, got %d", c)
	}
	// Exporting Bob's doc containing an embedded ```table``` pointing to Alice's table MUST NOT leak Alice's rows!
	code, bobZip := e.raw(bob, "GET", "/api/docs/"+docB+"/export", nil)
	if code != 200 {
		t.Fatalf("bob export docB: %d", code)
	}
	for name, content := range readZip(t, bobZip) {
		if strings.Contains(content, "AliceBitableRowSecret") || strings.Contains(content, "Alice Revenue") {
			t.Fatalf("bob's exported zip file %s leaked Alice's embedded table content:\n%s", name, content)
		}
	}

	// --- Verify Bitable Link Isolation ---
	if c, res := e.do(bob, "POST", "/api/tables/"+tblB+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "field.create", "id": "fldhacklnk", "name": "CrossLink", "type": "link", "options": map[string]any{"table": tblA}, "sort": 10},
		},
	}); c != 403 {
		t.Fatalf("expected 403 when bob links to alice's private table, got %d %v", c, res)
	}
	if c, _ := e.do(bob, "POST", "/api/tables/"+tblA+"/query", map[string]any{}); c != 404 {
		t.Fatalf("expected 404 when bob queries alice's table, got %d", c)
	}
	_, bobTablesRaw := e.raw(bob, "GET", "/api/tables", nil)
	if strings.Contains(string(bobTablesRaw), tblA) {
		t.Fatalf("GET /api/tables leaked alice's table to bob: %s", bobTablesRaw)
	}

	// --- Verify Search, Tags, Pins, Recent, FindNodes, and Backlinks Isolation ---
	for _, q := range []string{"QuantumSecretKeyword", "AliceBitableRowSecret"} {
		_, sRaw := e.raw(bob, "GET", "/api/search?q="+q, nil)
		if strings.Contains(string(sRaw), docA) || strings.Contains(string(sRaw), tblA) {
			t.Fatalf("bob search %q leaked alice data: %s", q, sRaw)
		}
	}
	_, tagSearchRaw := e.raw(bob, "GET", "/api/search?tag=alice-only", nil)
	if strings.Contains(string(tagSearchRaw), docA) {
		t.Fatalf("bob tag search leaked alice doc: %s", tagSearchRaw)
	}
	_, tagsRaw := e.raw(bob, "GET", "/api/tags", nil)
	if strings.Contains(string(tagsRaw), "alice-only") {
		t.Fatalf("bob /api/tags leaked alice-only tag: %s", tagsRaw)
	}
	_, pinsRaw := e.raw(bob, "GET", "/api/pins", nil)
	if strings.Contains(string(pinsRaw), docA) {
		t.Fatalf("bob /api/pins leaked alice pin: %s", pinsRaw)
	}
	if c, _ := e.do(bob, "PUT", "/api/pins/"+docA, nil); c != 404 {
		t.Fatalf("expected 404 when bob pins alice's doc, got %d", c)
	}
	_, recentRaw := e.raw(bob, "GET", "/api/recent", nil)
	if strings.Contains(string(recentRaw), docA) || strings.Contains(string(recentRaw), tblA) {
		t.Fatalf("bob /api/recent leaked alice items: %s", recentRaw)
	}
	_, findRaw := e.raw(bob, "GET", "/api/nodes/find?q=Alice", nil)
	if strings.Contains(string(findRaw), docA) || strings.Contains(string(findRaw), tblA) {
		t.Fatalf("bob /api/nodes/find leaked alice items: %s", findRaw)
	}
	// Alice viewing docA backlinks MUST NOT see Bob's private docB!
	_, aliceBLRaw := e.raw(alice, "GET", "/api/nodes/"+docA+"/backlinks", nil)
	if strings.Contains(string(aliceBLRaw), docB) {
		t.Fatalf("alice backlinks leaked bob's private docB: %s", aliceBLRaw)
	}

	// --- Verify Templates, Shares & Trash Isolation ---
	_, bobTplsRaw := e.raw(bob, "GET", "/api/templates", nil)
	if strings.Contains(string(bobTplsRaw), tplAID) || strings.Contains(string(bobTplsRaw), tplARepoID) {
		t.Fatalf("bob templates leaked alice templates: %s", bobTplsRaw)
	}
	if c, _ := e.do(bob, "POST", "/api/templates/"+tplAID+"/apply", map[string]any{"repo_id": repoB}); c != 404 {
		t.Fatalf("expected 404 applying alice's private template, got %d", c)
	}
	_, bobSharesRaw := e.raw(bob, "GET", "/api/shares", nil)
	if strings.Contains(string(bobSharesRaw), shareATok) {
		t.Fatalf("bob shares leaked alice share: %s", bobSharesRaw)
	}
	if c, _ := e.do(bob, "DELETE", "/api/shares/"+shareATok, nil); c != 404 {
		t.Fatalf("expected 404 when bob deletes alice's share, got %d", c)
	}
	// Logged-in Bob MUST NOT bypass Alice's share password!
	if c, m := e.do(bob, "GET", "/api/s/"+shareATok, nil); c != 401 || m["need_password"] != true {
		t.Fatalf("logged-in bob bypassed alice's share password: %d %v", c, m)
	}

	// Bob's emptyTrash MUST purge only Bob's trash and leave Alice's trash intact!
	_, bobTrashRaw := e.raw(bob, "GET", "/api/trash", nil)
	if strings.Contains(string(bobTrashRaw), trashDocA) || strings.Contains(string(bobTrashRaw), trashRepoA) {
		t.Fatalf("bob trash leaked alice's trashed items: %s", bobTrashRaw)
	}
	if c, res := e.do(bob, "DELETE", "/api/trash", nil); c != 200 || int(res["purged"].(float64)) != 1 {
		t.Fatalf("bob emptyTrash: %d %v", c, res)
	}
	_, aliceTrashRaw := e.raw(alice, "GET", "/api/trash", nil)
	if !strings.Contains(string(aliceTrashRaw), trashDocA) || !strings.Contains(string(aliceTrashRaw), trashRepoA) {
		t.Fatalf("bob's emptyTrash wiped alice's trash! remaining: %s", aliceTrashRaw)
	}

	// --- Verify Scoped /files/{id} Attachment Isolation ---
	if c, b := e.raw(alice, "GET", attA.URL, nil); c != 200 || string(b) != "ALICE-TOP-SECRET-ATTACHMENT" {
		t.Fatalf("alice cookie file read failed: %d %q", c, b)
	}
	if c, _ := e.raw(bob, "GET", attA.URL, nil); c != 403 {
		t.Fatalf("expected 403 when bob accesses alice's attachment with cookie, got %d", c)
	}
	if c, _, _ := getWithHeaders(t, &http.Client{}, e.ts.URL+attA.URL, map[string]string{"Authorization": "Bearer " + keyA}); c != 200 {
		t.Fatalf("alice MCP key file read failed: %d", c)
	}
	if c, _, _ := getWithHeaders(t, &http.Client{}, e.ts.URL+attA.URL, map[string]string{"Authorization": "Bearer " + keyB}); c != 403 {
		t.Fatalf("expected 403 when bob's MCP key reads alice's attachment, got %d", c)
	}
	bobBasic := "Basic " + base64.StdEncoding.EncodeToString([]byte("bob:bob-password"))
	if c, _, _ := getWithHeaders(t, &http.Client{}, e.ts.URL+attA.URL, map[string]string{"Authorization": bobBasic}); c != 403 {
		t.Fatalf("expected 403 when bob Basic Auth reads alice's attachment, got %d", c)
	}

	// --- Verify MCP & Web Clipper Isolation ---
	if c, _ := e.do(bob, "DELETE", "/api/mcp/grants/"+grantAID, nil); c != 404 {
		t.Fatalf("expected 404 when bob revokes alice's MCP grant, got %d", c)
	}
	_, mcpRepos := mcpCall(t, e.ts.URL, keyB, "list_repos", map[string]any{})
	mcpReposBytes, _ := json.Marshal(mcpRepos)
	if strings.Contains(string(mcpReposBytes), repoA) || !strings.Contains(string(mcpReposBytes), repoB) {
		t.Fatalf("bob MCP list_repos leaked alice repo: %s", mcpReposBytes)
	}
	_, mcpReadA := mcpCall(t, e.ts.URL, keyB, "read_doc", map[string]any{"doc_id": docA})
	if mcpReadA["result"].(map[string]any)["isError"] != true {
		t.Fatalf("expected MCP read_doc error when bob reads alice's docA: %v", mcpReadA)
	}
	_, mcpTblA := mcpCall(t, e.ts.URL, keyB, "query_table_records", map[string]any{"table_id": tblA})
	if mcpTblA["result"].(map[string]any)["isError"] != true {
		t.Fatalf("expected MCP query_table_records error when bob queries alice's tblA: %v", mcpTblA)
	}
	_, mcpResList := mcpRPC(t, e.ts.URL, keyB, "resources/list", map[string]any{})
	mcpResBytes, _ := json.Marshal(mcpResList)
	if strings.Contains(string(mcpResBytes), repoA) || strings.Contains(string(mcpResBytes), docA) {
		t.Fatalf("bob MCP resources/list leaked alice resources: %s", mcpResBytes)
	}

	for _, authHdr := range []string{"Bearer " + keyB, bobBasic} {
		targets := clipReq(t, e, authHdr, "GET", "/api/clip/targets", nil, 200)
		tBytes, _ := json.Marshal(targets)
		if strings.Contains(string(tBytes), repoA) || !strings.Contains(string(tBytes), repoB) {
			t.Fatalf("bob clipper targets (%s) leaked alice repo: %s", authHdr, tBytes)
		}
		clipReq(t, e, authHdr, "GET", "/api/clip/docs/"+docA, nil, 404)
		clipReq(t, e, authHdr, "POST", "/api/clip/docs", map[string]any{"target_id": repoA, "title": "Intrude", "markdown": "x"}, 404)
	}

	// --- Verify /api/events SSE Repo-Scoped Isolation ---
	aliceCh, cancelAlice := openSSEStream(t, e.ts.URL, alice)
	defer cancelAlice()
	bobCh, cancelBob := openSSEStream(t, e.ts.URL, bob)
	defer cancelBob()

	// Alice updates docA in repoA -> Alice receives doc.updated; Bob receives NOTHING!
	if c, _ := e.do(alice, "PUT", "/api/docs/"+docA, map[string]any{"markdown": "Live SSE update from Alice"}); c != 200 {
		t.Fatalf("alice saveDoc: %d", c)
	}
	select {
	case msg := <-aliceCh:
		if !strings.Contains(msg, docA) || !strings.Contains(msg, "doc.updated") {
			t.Fatalf("unexpected SSE event for alice: %s", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("alice did not receive SSE event for her own repoA")
	}
	select {
	case leaked := <-bobCh:
		t.Fatalf("SSE event for alice's private repoA leaked to bob: %s", leaked)
	case <-time.After(150 * time.Millisecond):
		// Expected: zero events delivered to bob!
	}
}

func TestInSiteRepoCollaborationRolesPermissionsAndLeave(t *testing.T) {
	allowReg := true
	e := newEnv(t, func(cfg *Config) {
		cfg.AllowRegister = &allowReg
	})

	alice := newClient()
	_, regA := e.do(alice, "POST", "/api/auth/register", map[string]string{"username": "alice", "display_name": "Alice Owner", "password": "password-123"})
	aliceID := regA["user"].(map[string]any)["id"].(string)

	bob := newClient()
	_, regB := e.do(bob, "POST", "/api/auth/register", map[string]string{"username": "bob", "display_name": "Bob Editor", "password": "password-123"})
	bobID := regB["user"].(map[string]any)["id"].(string)

	charlie := newClient()
	_, regC := e.do(charlie, "POST", "/api/auth/register", map[string]string{"username": "charlie", "display_name": "Charlie Viewer", "password": "password-123"})
	charlieID := regC["user"].(map[string]any)["id"].(string)

	// User lookup excludes self and finds collaborators by username/display_name
	code, lookupRes := e.do(alice, "GET", "/api/users/lookup?q=editor", nil)
	usersFound := lookupRes["users"].([]any)
	if code != 200 || len(usersFound) != 1 || usersFound[0].(map[string]any)["username"] != "bob" {
		t.Fatalf("GET /api/users/lookup: %d %v", code, lookupRes)
	}

	// Alice creates shared Repo, Doc with Attachment, and Table
	_, repoRes := e.do(alice, "POST", "/api/repos", map[string]string{"name": "Team Engineering"})
	repoID := repoRes["id"].(string)
	if repoRes["owner_id"] != aliceID || repoRes["owner_username"] != "alice" || repoRes["role"] != "owner" || int(repoRes["member_count"].(float64)) != 1 {
		t.Fatalf("unexpected initial repo metadata: %v", repoRes)
	}

	att := uploadForClient(t, e.ts.URL, alice, "architecture.svg", "<svg>team</svg>")
	_, docRes := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoID,
		"type":     "doc",
		"title":    "Team Spec",
		"markdown": "Spec diagram: ![d](" + att.URL + ")",
	})
	docID := docRes["id"].(string)
	_, tblRes := e.do(alice, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "table", "title": "Sprint Tasks"})
	tblID := tblRes["id"].(string)
	_, tblData := e.do(alice, "GET", "/api/tables/"+tblID, nil)
	primaryFID := tblData["fields"].([]any)[0].(map[string]any)["id"].(string)

	// Cannot add owner as collaborator -> 400
	if c, _ := e.do(alice, "POST", "/api/repos/"+repoID+"/members", map[string]string{"username": "alice", "role": "editor"}); c != 400 {
		t.Fatalf("expected 400 adding owner as collaborator, got %d", c)
	}

	// Alice adds Bob as editor and Charlie as viewer
	code, addBob := e.do(alice, "POST", "/api/repos/"+repoID+"/members", map[string]string{"username": "bob", "role": "editor"})
	if code != 200 || addBob["ok"] != true {
		t.Fatalf("add bob: %d %v", code, addBob)
	}
	code, addCharlie := e.do(alice, "POST", "/api/repos/"+repoID+"/members", map[string]string{"user_id": charlieID, "role": "viewer"})
	if code != 200 || len(addCharlie["members"].([]any)) != 3 {
		t.Fatalf("add charlie: %d %v", code, addCharlie)
	}

	// Verify enriched Repo metadata for Editor & Viewer
	_, bobRepo := e.do(bob, "GET", "/api/repos/"+repoID, nil)
	if bobRepo["role"] != "editor" || bobRepo["owner_username"] != "alice" || int(bobRepo["member_count"].(float64)) != 3 {
		t.Fatalf("unexpected bob repo view: %v", bobRepo)
	}
	_, charlieRepo := e.do(charlie, "GET", "/api/repos/"+repoID, nil)
	if charlieRepo["role"] != "viewer" || int(charlieRepo["member_count"].(float64)) != 3 {
		t.Fatalf("unexpected charlie repo view: %v", charlieRepo)
	}

	// Connect Charlie (viewer) to SSE -> verifies viewer receives real-time updates on shared repo!
	charlieSSE, cancelCharlieSSE := openSSEStream(t, e.ts.URL, charlie)
	defer cancelCharlieSSE()

	// --- Editor (Bob) can read, edit docs/tables, access referenced files, use Clipper, but CANNOT delete repo or manage members ---
	if c, b := e.raw(bob, "GET", att.URL, nil); c != 200 || string(b) != "<svg>team</svg>" {
		t.Fatalf("editor bob should read repo-referenced attachment: %d %q", c, b)
	}
	if c, _ := e.do(bob, "PUT", "/api/docs/"+docID, map[string]any{"markdown": "Edited by Bob\n\n![d](" + att.URL + ")"}); c != 200 {
		t.Fatalf("editor bob saveDoc failed: %d", c)
	}
	select {
	case evt := <-charlieSSE:
		if !strings.Contains(evt, docID) {
			t.Fatalf("expected doc.updated SSE for viewer charlie, got %s", evt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("viewer charlie did not receive SSE event on shared repo")
	}

	if c, _ := e.do(bob, "POST", "/api/tables/"+tblID+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "record.create", "id": "recbob0001", "sort": 10, "data": map[string]any{primaryFID: "Bob Sprint Item"}},
		},
	}); c != 200 {
		t.Fatalf("editor bob tableOps failed: %d", c)
	}
	// Record history must attribute the change to "bob"!
	_, histRaw := e.raw(alice, "GET", "/api/tables/"+tblID+"/records/recbob0001/history", nil)
	if !strings.Contains(string(histRaw), `"actor":"bob"`) {
		t.Fatalf("expected record history actor=bob, got: %s", histRaw)
	}
	if c, _ := e.do(bob, "DELETE", "/api/repos/"+repoID, nil); c != 403 {
		t.Fatalf("editor bob must get 403 deleting repo, got %d", c)
	}
	if c, _ := e.do(bob, "PATCH", "/api/repos/"+repoID+"/members/"+charlieID, map[string]string{"role": "editor"}); c != 403 {
		t.Fatalf("editor bob must get 403 modifying members, got %d", c)
	}
	if c, _ := e.do(bob, "DELETE", "/api/repos/"+repoID+"/members/"+charlieID, nil); c != 403 {
		t.Fatalf("editor bob must get 403 removing another collaborator, got %d", c)
	}

	// --- Viewer (Charlie) can read, search, export, pin, and read referenced files, but gets 403 on ALL writes ---
	e.srv.indexPending(now() + tableIndexDelay.Milliseconds() + 1)
	if c, d := e.do(charlie, "GET", "/api/docs/"+docID, nil); c != 200 || !strings.Contains(d["markdown"].(string), "Edited by Bob") {
		t.Fatalf("viewer charlie getDoc: %d %v", c, d)
	}
	if c, _ := e.raw(charlie, "GET", att.URL, nil); c != 200 {
		t.Fatalf("viewer charlie read referenced attachment: %d", c)
	}
	if c, sRaw := e.raw(charlie, "GET", "/api/search?q=Bob+Sprint", nil); c != 200 || !strings.Contains(string(sRaw), tblID) {
		t.Fatalf("viewer charlie search shared table: %d %s", c, sRaw)
	}
	if c, _ := e.raw(charlie, "GET", "/api/repos/"+repoID+"/export", nil); c != 200 {
		t.Fatalf("viewer charlie exportRepo: %d", c)
	}
	if c, _ := e.do(charlie, "PUT", "/api/pins/"+docID, nil); c != 200 {
		t.Fatalf("viewer charlie pin doc: %d", c)
	}

	// All write endpoints MUST reject viewer Charlie with 403!
	for _, wr := range []struct {
		method, path string
		body         any
	}{
		{"PATCH", "/api/repos/" + repoID, map[string]string{"name": "Renamed"}},
		{"DELETE", "/api/repos/" + repoID, nil},
		{"POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "doc", "title": "NoWrite"}},
		{"PATCH", "/api/nodes/" + docID, map[string]string{"title": "NoRename"}},
		{"POST", "/api/nodes/" + docID + "/duplicate", nil},
		{"DELETE", "/api/nodes/" + docID, nil},
		{"PUT", "/api/docs/" + docID, map[string]any{"markdown": "NoSave"}},
		{"POST", "/api/tables/" + tblID + "/ops", map[string]any{"ops": []any{}}},
		{"POST", "/api/tables/" + tblID + "/records/recbob0001/doc", map[string]any{}},
		{"POST", "/api/shares", map[string]any{"target_type": "node", "target_id": docID}},
		{"POST", "/api/templates", map[string]any{"repo_id": repoID, "kind": "doc", "title": "NoTpl"}},
		{"POST", "/api/templates/tpl_builtin_meeting/apply", map[string]any{"repo_id": repoID}},
	} {
		if c, _ := e.do(charlie, wr.method, wr.path, wr.body); c != 403 {
			t.Fatalf("expected 403 for viewer charlie on %s %s, got %d", wr.method, wr.path, c)
		}
	}

	// Viewer Charlie creates his own repo & table: two-way link to tblID (which mutates tblID) is 403, one-way link is 200!
	_, cRepoRes := e.do(charlie, "POST", "/api/repos", map[string]string{"name": "Charlie Own"})
	cRepoID := cRepoRes["id"].(string)
	_, cTblRes := e.do(charlie, "POST", "/api/nodes", map[string]any{"repo_id": cRepoID, "type": "table", "title": "Charlie Table"})
	cTblID := cTblRes["id"].(string)
	if c, _ := e.do(charlie, "POST", "/api/tables/"+cTblID+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "field.create", "id": "fldtwoway1", "name": "TwoWay", "type": "link", "options": map[string]any{"table": tblID, "pair": "fldpair001"}, "sort": 10},
		},
	}); c != 403 {
		t.Fatalf("expected 403 when viewer creates two-way link mutating read-only table, got %d", c)
	}
	if c, _ := e.do(charlie, "POST", "/api/tables/"+cTblID+"/ops", map[string]any{
		"ops": []map[string]any{
			{"op": "field.create", "id": "fldoneway1", "name": "OneWay", "type": "link", "options": map[string]any{"table": tblID}, "sort": 10},
		},
	}); c != 200 {
		t.Fatalf("expected 200 when viewer creates one-way link to readable table, got %d", c)
	}

	// Alice downgrades Bob from editor to viewer -> Bob immediately loses write permission!
	if c, _ := e.do(alice, "PATCH", "/api/repos/"+repoID+"/members/"+bobID, map[string]string{"role": "viewer"}); c != 200 {
		t.Fatalf("downgrade bob to viewer: %d", c)
	}
	if c, _ := e.do(bob, "PUT", "/api/docs/"+docID, map[string]any{"markdown": "Should fail now"}); c != 403 {
		t.Fatalf("expected 403 after downgrading bob to viewer, got %d", c)
	}

	// Charlie leaves the shared repo -> his pin on docID is removed and he loses all access!
	if c, _ := e.do(charlie, "DELETE", "/api/repos/"+repoID+"/members/"+charlieID, nil); c != 200 {
		t.Fatalf("charlie leave repo: %d", c)
	}
	_, charliePins := e.raw(charlie, "GET", "/api/pins", nil)
	if strings.Contains(string(charliePins), docID) {
		t.Fatalf("charlie's pin on docID survived leaving repo: %s", charliePins)
	}
	if c, _ := e.do(charlie, "GET", "/api/repos/"+repoID, nil); c != 404 {
		t.Fatalf("expected 404 after charlie left repo, got %d", c)
	}
	if c, _ := e.raw(charlie, "GET", att.URL, nil); c != 403 {
		t.Fatalf("expected 403 on attachment after charlie left repo, got %d", c)
	}
}

func TestAdminUserManagementOpsGuardsDisableAndDeleteCascade(t *testing.T) {
	// Use DB-managed admin (no AdminPassword env lock) so we can also test multi-admin last-admin protection!
	cfg := Config{DataDir: t.TempDir(), AdminUser: "sysadmin", MaxUploadMB: 10, TrashDays: 30}
	srv, err := New(cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	initHash, _ := hashPassword("admin-pass-123")
	_ = srv.setSetting("admin_password_hash", initHash)
	if err := srv.initAuth(); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
	})
	e := &testEnv{t: t, srv: srv, ts: ts, admin: newClient()}
	code, loginAdm := e.do(e.admin, "POST", "/api/auth/login", map[string]string{"password": "admin-pass-123"})
	if code != 200 {
		t.Fatalf("sysadmin login: %d", code)
	}
	sysAdminID := loginAdm["user"].(map[string]any)["id"].(string)

	// Admin creates regular user Dave via POST /api/admin/users
	code, daveObj := e.do(e.admin, "POST", "/api/admin/users", map[string]any{
		"username":     "dave",
		"display_name": "Dave Member",
		"password":     "dave-pass-123",
		"role":         "user",
	})
	if code != 201 || daveObj["username"] != "dave" || daveObj["role"] != "user" {
		t.Fatalf("POST /api/admin/users: %d %v", code, daveObj)
	}
	daveID := daveObj["id"].(string)

	// Dave logs in, creates a repo, doc, share, and MCP/Clipper key
	dave := newClient()
	if c, _ := e.do(dave, "POST", "/api/auth/login", map[string]string{"username": "dave", "password": "dave-pass-123"}); c != 200 {
		t.Fatalf("dave login: %d", c)
	}
	_, daveRepoRes := e.do(dave, "POST", "/api/repos", map[string]string{"name": "Dave Repo"})
	daveRepoID := daveRepoRes["id"].(string)
	_, daveDocRes := e.do(dave, "POST", "/api/nodes", map[string]any{
		"repo_id":  daveRepoID,
		"type":     "doc",
		"title":    "Dave Notes",
		"markdown": "DaveUniqueSearchToken",
	})
	daveDocID := daveDocRes["id"].(string)
	_, daveShare := e.do(dave, "POST", "/api/shares", map[string]any{"target_type": "node", "target_id": daveDocID})
	daveShareTok := daveShare["token"].(string)
	_, daveKeyRes := e.do(dave, "POST", "/api/mcp/keys", map[string]any{
		"name":   "Dave MCP",
		"scopes": []string{"mcp:read", "clipper:write"},
	})
	daveKey := daveKeyRes["token"].(string)

	// Regular user Dave MUST receive 403 on all system admin & ops endpoints!
	for _, admEP := range []struct {
		method, path string
		body         any
	}{
		{"GET", "/api/admin/users", nil},
		{"POST", "/api/admin/users", map[string]any{"username": "hacker", "password": "password-123"}},
		{"PATCH", "/api/admin/users/" + sysAdminID, map[string]any{"disabled": true}},
		{"DELETE", "/api/admin/users/" + sysAdminID, nil},
		{"GET", "/api/audit-logs", nil},
		{"PATCH", "/api/settings", map[string]any{"allow_register": true}},
		{"GET", "/api/files/stats", nil},
		{"POST", "/api/files/cleanup", nil},
		{"GET", "/api/backup/config", nil},
		{"PUT", "/api/backup/config", map[string]any{"target": "none"}},
		{"POST", "/api/backup/run", nil},
		{"GET", "/api/backup/runs", nil},
		{"GET", "/api/backup/snapshots", nil},
		{"POST", "/api/backup/restore", map[string]any{"snapshot_id": "x"}},
		{"GET", "/api/backup/download-db", nil},
	} {
		if c, _ := e.do(dave, admEP.method, admEP.path, admEP.body); c != 403 {
			t.Fatalf("expected 403 for regular user dave on %s %s, got %d", admEP.method, admEP.path, c)
		}
	}

	// GET /api/admin/users lists users with repo_count
	code, listRes := e.do(e.admin, "GET", "/api/admin/users", nil)
	if code != 200 {
		t.Fatalf("GET /api/admin/users: %d", code)
	}
	foundDaveCount := false
	for _, item := range listRes["users"].([]any) {
		u := item.(map[string]any)
		if u["id"] == daveID && int(u["repo_count"].(float64)) == 1 {
			foundDaveCount = true
		}
	}
	if !foundDaveCount {
		t.Fatalf("expected dave repo_count=1 in /api/admin/users: %v", listRes)
	}

	// Admin self-protection: cannot disable, demote, or delete self
	if c, _ := e.do(e.admin, "PATCH", "/api/admin/users/"+sysAdminID, map[string]any{"disabled": true}); c != 400 {
		t.Fatalf("expected 400 disabling self, got %d", c)
	}
	if c, _ := e.do(e.admin, "PATCH", "/api/admin/users/"+sysAdminID, map[string]any{"role": "user"}); c != 400 {
		t.Fatalf("expected 400 demoting self, got %d", c)
	}
	if c, _ := e.do(e.admin, "DELETE", "/api/admin/users/"+sysAdminID, nil); c != 400 {
		t.Fatalf("expected 400 deleting self, got %d", c)
	}

	// Disabling Dave immediately invalidates his active session cookie, login, MCP key, and Clipper key!
	code, disRes := e.do(e.admin, "PATCH", "/api/admin/users/"+daveID, map[string]any{"disabled": true})
	if code != 200 || disRes["disabled"] != true {
		t.Fatalf("disable dave: %d %v", code, disRes)
	}
	if c, _ := e.do(dave, "GET", "/api/repos", nil); c != 401 {
		t.Fatalf("disabled dave's active session should immediately return 401, got %d", c)
	}
	if c, m := e.do(newClient(), "POST", "/api/auth/login", map[string]string{"username": "dave", "password": "dave-pass-123"}); c != 403 || !strings.Contains(m["error"].(string), "禁用") {
		t.Fatalf("disabled dave login should return 403, got %d %v", c, m)
	}
	if c, _ := mcpCall(t, e.ts.URL, daveKey, "list_repos", map[string]any{}); c != 401 {
		t.Fatalf("disabled dave's MCP key should return 401, got %d", c)
	}
	clipReq(t, e, "Bearer "+daveKey, "GET", "/api/clip/targets", nil, 401)

	// Re-enable Dave and reset his password via PATCH /api/admin/users/{id}
	if c, _ := e.do(e.admin, "PATCH", "/api/admin/users/"+daveID, map[string]any{
		"disabled":     false,
		"new_password": "dave-reset-password",
	}); c != 200 {
		t.Fatalf("re-enable & reset dave password: %d", c)
	}
	if c, _ := e.do(dave, "POST", "/api/auth/login", map[string]string{"username": "dave", "password": "dave-reset-password"}); c != 200 {
		t.Fatalf("dave login after password reset failed: %d", c)
	}

	// Delete Dave via DELETE /api/admin/users/{id} -> cleans up FTS, shares, and cascades all data
	var daveDocRowID int64
	if err := e.srv.roDB().QueryRow(`SELECT rowid FROM nodes WHERE id = ?`, daveDocID).Scan(&daveDocRowID); err != nil || daveDocRowID == 0 {
		t.Fatalf("daveDocRowID lookup failed: %d %v", daveDocRowID, err)
	}
	if c, _ := e.do(e.admin, "DELETE", "/api/admin/users/"+daveID, nil); c != 200 {
		t.Fatalf("DELETE /api/admin/users/%s: %d", daveID, c)
	}
	var ftsCnt, shareCnt, repoCnt int
	_ = e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM docs_fts WHERE rowid = ?`, daveDocRowID).Scan(&ftsCnt)
	_ = e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM shares WHERE token = ?`, daveShareTok).Scan(&shareCnt)
	_ = e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM repos WHERE id = ?`, daveRepoID).Scan(&repoCnt)
	if ftsCnt != 0 || shareCnt != 0 || repoCnt != 0 {
		t.Fatalf("expected clean cascade on user delete, got fts=%d shares=%d repos=%d", ftsCnt, shareCnt, repoCnt)
	}
}

func TestNodeMembersCollaborationAndIsolation(t *testing.T) {
	allow := true
	e := newEnv(t, func(cfg *Config) {
		cfg.AdminUser = "sysadmin"
		cfg.AdminPassword = "pw"
		cfg.AllowRegister = &allow
	})

	register := func(username, displayName string) (*http.Client, string) {
		c := newClient()
		code, res := e.do(c, "POST", "/api/auth/register", map[string]string{
			"username":     username,
			"display_name": displayName,
			"password":     username + "-pass-123",
		})
		if code != 201 {
			t.Fatalf("register %s: %d %v", username, code, res)
		}
		return c, res["user"].(map[string]any)["id"].(string)
	}

	alice, _ := register("alice_node", "Alice")
	bob, bobID := register("bob_node", "Bob")
	charlie, charlieID := register("charlie_node", "Charlie")

	// Alice creates a private repo with confidential docs and a subtree to share
	code, repoRes := e.do(alice, "POST", "/api/repos", map[string]string{
		"name": "机密战略总库",
	})
	if code != 201 {
		t.Fatalf("create repo: %d %v", code, repoRes)
	}
	repoID := repoRes["id"].(string)

	secretAtt := uploadForClient(t, e.ts.URL, alice, "secret.txt", "top-secret-payroll")
	sharedAtt := uploadForClient(t, e.ts.URL, alice, "spec.txt", "shared-product-spec")

	_, secretDoc := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoID,
		"type":     "doc",
		"title":    "绝密高管薪资表",
		"markdown": "机密暗号Omega ![secret](" + secretAtt.URL + ")",
	})
	secretDocID := secretDoc["id"].(string)

	_, parentFolder := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoID,
		"type":     "doc",
		"title":    "内部未公开事业部",
		"markdown": "私有上级目录",
	})
	parentFolderID := parentFolder["id"].(string)

	_, sharedDoc := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":   repoID,
		"parent_id": parentFolderID,
		"type":      "doc",
		"title":     "联合产品方案",
		"markdown":  "共享正文Alpha ![spec](" + sharedAtt.URL + ")",
	})
	sharedDocID := sharedDoc["id"].(string)

	_, childDoc := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":   repoID,
		"parent_id": sharedDocID,
		"type":      "doc",
		"title":     "方案技术附录",
		"markdown":  "子页面Beta",
	})
	childDocID := childDoc["id"].(string)

	_, childTable := e.do(alice, "POST", "/api/nodes", map[string]any{
		"repo_id":   repoID,
		"parent_id": sharedDocID,
		"type":      "table",
		"title":     "里程碑排期表",
	})
	childTableID := childTable["id"].(string)

	// Before invitation: Bob cannot access repo, sharedDoc, childDoc, childTable, or sharedAtt
	if c, _ := e.do(bob, "GET", "/api/docs/"+sharedDocID, nil); c != 404 {
		t.Fatalf("expected 404 before node invite, got %d", c)
	}
	if c, _ := e.raw(bob, "GET", sharedAtt.URL, nil); c != 403 {
		t.Fatalf("expected 403 on attachment before invite, got %d", c)
	}

	// Alice invites Bob to ONLY sharedDoc with editor + include_subtree=true
	code, addRes := e.do(alice, "POST", "/api/nodes/"+sharedDocID+"/members", map[string]any{
		"username":        "bob_node",
		"role":            "editor",
		"include_subtree": true,
	})
	if code != 200 || addRes["ok"] != true {
		t.Fatalf("add node member: %d %v", code, addRes)
	}

	// 1. Privacy isolation: Bob still does NOT see Alice's repo in /api/repos or /api/repos/{id}
	var bobRepos []map[string]any
	if code := e.doAny(bob, "GET", "/api/repos", nil, &bobRepos); code != 200 || len(bobRepos) != 0 {
		t.Fatalf("expected 0 repos for bob, got %d %v", code, bobRepos)
	}
	if c, _ := e.do(bob, "GET", "/api/repos/"+repoID, nil); c != 404 {
		t.Fatalf("expected 404 on repo detail for node-only collaborator, got %d", c)
	}
	if c, _ := e.do(bob, "GET", "/api/docs/"+secretDocID, nil); c != 404 {
		t.Fatalf("expected 404 on sibling private doc, got %d", c)
	}
	if c, _ := e.do(bob, "GET", "/api/docs/"+parentFolderID, nil); c != 404 {
		t.Fatalf("expected 404 on private parent doc, got %d", c)
	}
	if c, _ := e.raw(bob, "GET", secretAtt.URL, nil); c != 403 {
		t.Fatalf("expected 403 on sibling secret attachment, got %d", c)
	}
	if c, _ := e.raw(bob, "GET", sharedAtt.URL, nil); c != 200 {
		t.Fatalf("expected 200 on shared doc attachment, got %d", c)
	}

	// 2. /api/shared-with-me lists sharedDoc without leaking Alice's private repo name
	code, sharedRes := e.do(bob, "GET", "/api/shared-with-me", nil)
	if code != 200 {
		t.Fatalf("GET /api/shared-with-me: %d %v", code, sharedRes)
	}
	items := sharedRes["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("expected 1 shared-with-me item, got %v", items)
	}
	shItem := items[0].(map[string]any)
	if shItem["id"] != sharedDocID || shItem["role"] != "editor" || shItem["repo_accessible"] != false {
		t.Fatalf("unexpected shared item: %v", shItem)
	}
	if rName, _ := shItem["repo_name"].(string); rName != "" {
		t.Fatalf("leaked private repo_name %q to node-only collaborator!", rName)
	}

	// 3. Scoped tree (/api/repos/{repoID}/tree) returns ONLY sharedDoc + childDoc + childTable,
	// with sharedDoc.parent_id rewritten to nil so parentFolderID is never leaked!
	var scopedTree []map[string]any
	if code := e.doAny(bob, "GET", "/api/repos/"+repoID+"/tree", nil, &scopedTree); code != 200 || len(scopedTree) != 3 {
		t.Fatalf("expected 3 nodes in scoped tree, got %d %v", code, scopedTree)
	}
	for _, tn := range scopedTree {
		if tn["id"] == secretDocID || tn["id"] == parentFolderID {
			t.Fatalf("leaked private node in scoped tree: %v", tn)
		}
		if tn["id"] == sharedDocID && tn["parent_id"] != nil {
			t.Fatalf("expected unreadable parent_id to be nil on shared root, got %v", tn["parent_id"])
		}
	}

	// 4. Search & Recent leak neither private docs, nor private repo name, nor private parent folder title
	var hits []map[string]any
	if code := e.doAny(bob, "GET", "/api/search?q=机密暗号Omega", nil, &hits); code != 200 || len(hits) != 0 {
		t.Fatalf("expected 0 hits on private doc search, got %d %v", code, hits)
	}
	if code := e.doAny(bob, "GET", "/api/search?q=子页面Beta", nil, &hits); code != 200 || len(hits) != 1 {
		t.Fatalf("expected 1 hit on shared child doc search, got %d %v", code, hits)
	}
	if strings.Contains(hits[0]["repo_name"].(string), "机密战略") || strings.Contains(fmtString(hits[0]["path"]), "内部未公开") {
		t.Fatalf("leaked private repo/parent name in search hit: %v", hits[0])
	}

	// 5. Bob can edit sharedDoc, childDoc, and childTable + initRecordDoc, and create/delete child pages under sharedDoc,
	// but CANNOT create root nodes in Alice's repo or delete Alice's shared root sharedDoc!
	if c, _ := e.do(bob, "PUT", "/api/docs/"+sharedDocID, map[string]any{"markdown": "Bob协同更新![spec](" + sharedAtt.URL + ")"}); c != 200 {
		t.Fatalf("bob edit sharedDoc failed: %d", c)
	}
	if c, _ := e.do(bob, "PUT", "/api/docs/"+childDocID, map[string]any{"markdown": "Bob更新附录"}); c != 200 {
		t.Fatalf("bob edit childDoc failed: %d", c)
	}
	code, tblGet := e.do(bob, "GET", "/api/tables/"+childTableID, nil)
	if code != 200 {
		t.Fatalf("bob get childTable failed: %d", code)
	}
	firstRecID := tblGet["records"].([]any)[0].(map[string]any)["id"].(string)
	code, recDocRes := e.do(bob, "POST", "/api/tables/"+childTableID+"/records/"+firstRecID+"/doc", map[string]any{
		"markdown": "记录详情协同正文",
	})
	if code != 200 {
		t.Fatalf("bob initRecordDoc failed: %d %v", code, recDocRes)
	}
	if c, _ := e.do(bob, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "doc", "title": "越权根文档"}); c != 404 {
		t.Fatalf("expected 404 creating root doc without repo access, got %d", c)
	}
	if c, _ := e.do(bob, "DELETE", "/api/nodes/"+sharedDocID, nil); c != 403 {
		t.Fatalf("expected 403 deleting shared root doc, got %d", c)
	}
	code, subCreated := e.do(bob, "POST", "/api/nodes", map[string]any{
		"repo_id":   repoID,
		"parent_id": sharedDocID,
		"type":      "doc",
		"title":     "Bob新建子页面",
	})
	if code != 201 {
		t.Fatalf("bob create child page under sharedDoc failed: %d %v", code, subCreated)
	}
	bobSubID := subCreated["id"].(string)
	if c, _ := e.do(bob, "DELETE", "/api/nodes/"+bobSubID, nil); c != 200 {
		t.Fatalf("bob delete child page under sharedDoc failed: %d", c)
	}

	// 6. Real-time SSE isolation: Bob receives doc.updated for sharedDoc, NOT for secretDoc
	bobSSE, cancelSSE := openSSEStream(t, e.ts.URL, bob)
	defer cancelSSE()
	if c, _ := e.do(alice, "PUT", "/api/docs/"+secretDocID, map[string]any{"markdown": "机密更新不推送给Bob"}); c != 200 {
		t.Fatalf("alice update secretDoc: %d", c)
	}
	if c, _ := e.do(alice, "PUT", "/api/docs/"+sharedDocID, map[string]any{"markdown": "共享更新推送给Bob"}); c != 200 {
		t.Fatalf("alice update sharedDoc: %d", c)
	}
	deadline := time.After(3 * time.Second)
	gotSharedEvt := false
	for !gotSharedEvt {
		select {
		case raw := <-bobSSE:
			if strings.Contains(raw, secretDocID) || strings.Contains(raw, "绝密高管") {
				t.Fatalf("SSE leaked private secretDoc event to Bob: %s", raw)
			}
			if strings.Contains(raw, `"type":"doc.updated"`) && strings.Contains(raw, sharedDocID) {
				gotSharedEvt = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for sharedDoc SSE event on Bob's stream")
		}
	}

	// 7. Toggling include_subtree=false immediately hides childDoc & childTable from Bob
	if c, _ := e.do(alice, "PATCH", "/api/nodes/"+sharedDocID+"/members/"+bobID, map[string]any{
		"include_subtree": false,
	}); c != 200 {
		t.Fatalf("disable include_subtree: %d", c)
	}
	if c, _ := e.do(bob, "GET", "/api/docs/"+sharedDocID, nil); c != 200 {
		t.Fatalf("expected 200 on sharedDoc with include_subtree=false, got %d", c)
	}
	if c, _ := e.do(bob, "GET", "/api/docs/"+childDocID, nil); c != 404 {
		t.Fatalf("expected 404 on childDoc when include_subtree=false, got %d", c)
	}
	if c, _ := e.do(bob, "GET", "/api/tables/"+childTableID, nil); c != 404 {
		t.Fatalf("expected 404 on childTable when include_subtree=false, got %d", c)
	}

	// 8. Downgrading Bob to viewer allows read & pin, blocks edit
	if c, _ := e.do(alice, "PATCH", "/api/nodes/"+sharedDocID+"/members/"+bobID, map[string]any{
		"role": "viewer",
	}); c != 200 {
		t.Fatalf("downgrade bob to viewer: %d", c)
	}
	if c, _ := e.do(bob, "PUT", "/api/pins/"+sharedDocID, nil); c != 200 {
		t.Fatalf("bob pin sharedDoc: %d", c)
	}
	if c, _ := e.do(bob, "PUT", "/api/docs/"+sharedDocID, map[string]any{"markdown": "越权修改"}); c != 403 {
		t.Fatalf("expected 403 when viewer edits sharedDoc, got %d", c)
	}

	// 9. Repo viewer (Charlie) upgraded to editor on single sharedDoc can edit sharedDoc, but NOT secretDoc
	if c, _ := e.do(alice, "POST", "/api/repos/"+repoID+"/members", map[string]any{
		"username": "charlie_node",
		"role":     "viewer",
	}); c != 200 {
		t.Fatalf("add charlie as repo viewer: %d", c)
	}
	if c, _ := e.do(alice, "POST", "/api/nodes/"+sharedDocID+"/members", map[string]any{
		"user_id": charlieID,
		"role":    "editor",
	}); c != 200 {
		t.Fatalf("upgrade charlie on sharedDoc: %d", c)
	}
	if c, _ := e.do(charlie, "PUT", "/api/docs/"+sharedDocID, map[string]any{"markdown": "Charlie单篇升级可编辑"}); c != 200 {
		t.Fatalf("expected 200 for charlie editing sharedDoc, got %d", c)
	}
	if c, _ := e.do(charlie, "PUT", "/api/docs/"+secretDocID, map[string]any{"markdown": "Charlie无权改其他篇"}); c != 403 {
		t.Fatalf("expected 403 for charlie editing repo-viewer secretDoc, got %d", c)
	}

	// 10. Bob leaves collaboration -> cleans up pin and revokes access
	if c, _ := e.do(bob, "DELETE", "/api/nodes/"+sharedDocID+"/members/"+bobID, nil); c != 200 {
		t.Fatalf("bob leave collaboration: %d", c)
	}
	if c, _ := e.do(bob, "GET", "/api/docs/"+sharedDocID, nil); c != 404 {
		t.Fatalf("expected 404 after bob left collaboration, got %d", c)
	}
	var bobPins []map[string]any
	if code := e.doAny(bob, "GET", "/api/pins", nil, &bobPins); code != 200 || len(bobPins) != 0 {
		t.Fatalf("expected bob's pin on sharedDoc to be cleaned up, got %d %v", code, bobPins)
	}
}

func (e *testEnv) doAny(c *http.Client, method, path string, body any, out any) int {
	e.t.Helper()
	code, raw := e.raw(c, method, path, body)
	if out != nil {
		_ = json.Unmarshal(raw, out)
	}
	return code
}

func fmtString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}
