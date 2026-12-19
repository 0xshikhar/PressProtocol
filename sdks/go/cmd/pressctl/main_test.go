package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	pressprotocol "github.com/0xshikhar/PressProtocol/sdks/go"
)

func TestKeygenAndVersion(t *testing.T) {
	var out, errOut bytes.Buffer
	if err := run([]string{"version"}, &out, &errOut); err != nil {
		t.Fatalf("version failed: %v", err)
	}
	if !strings.Contains(out.String(), "pressctl v") {
		t.Fatalf("unexpected version output: %q", out.String())
	}

	out.Reset()
	if err := run([]string{"keygen", "--json"}, &out, &errOut); err != nil {
		t.Fatalf("keygen failed: %v", err)
	}
	var kp pressprotocol.KeyPair
	if err := json.Unmarshal(out.Bytes(), &kp); err != nil {
		t.Fatalf("invalid keygen JSON: %v", err)
	}
	if len(kp.PublicKey) != 64 || len(kp.PrivateKey) == 0 {
		t.Fatalf("unexpected keypair lengths: pub=%d priv=%d", len(kp.PublicKey), len(kp.PrivateKey))
	}
}

func TestPublishLocalAndVerifyRejectsTampering(t *testing.T) {
	dir := t.TempDir()
	mdPath := filepath.Join(dir, "dispatch.md")
	if err := os.WriteFile(mdPath, []byte("# Go CLI\n\nAir-gapped dispatch."), 0o600); err != nil {
		t.Fatal(err)
	}
	proofPath := filepath.Join(dir, "dispatch.pressproof.json")

	var out, errOut bytes.Buffer
	if err := run([]string{
		"publish", "--local-only", "--out", proofPath, "--title", "Go CLI", "--tags", "go,cli", "--json", mdPath,
	}, &out, &errOut); err != nil {
		t.Fatalf("local publish failed: %v", err)
	}

	out.Reset()
	if err := run([]string{"verify", "--json", proofPath}, &out, &errOut); err != nil {
		t.Fatalf("verify valid proof failed: %v", err)
	}
	if !strings.Contains(out.String(), `"valid": true`) {
		t.Fatalf("expected valid=true in verify output, got %s", out.String())
	}

	// Tamper content inside .pressproof.json
	raw, _ := os.ReadFile(proofPath)
	tampered := strings.Replace(string(raw), "Air-gapped dispatch.", "Tampered dispatch.", 1)
	if err := os.WriteFile(proofPath, []byte(tampered), 0o600); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	if err := run([]string{"verify", "--json", proofPath}, &out, &errOut); err == nil {
		t.Fatalf("expected tampered proof verification to fail")
	}
}

func TestRemotePublishResolveHealthAndNodeStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "POST" && r.URL.Path == "/api/v1/publish/signed":
			_ = json.NewEncoder(w).Encode(pressprotocol.PublishResponse{
				Success: true,
				CID:     "bafkreigocliremote0000000000000000000000000000000000000000",
				Title:   "Remote Article",
			})
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/api/v1/resolve/"):
			_ = json.NewEncoder(w).Encode(pressprotocol.ResolveResponse{
				CID:     "bafkreigocliremote0000000000000000000000000000000000000000",
				Title:   "Remote Article",
				Content: "Body text",
			})
		case r.Method == "GET" && r.URL.Path == "/api/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "ok"})
		case r.Method == "GET" && r.URL.Path == "/api/node/status":
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "online"})
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	mdPath := filepath.Join(dir, "remote.md")
	if err := os.WriteFile(mdPath, []byte("Body text"), 0o600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	if err := run([]string{"publish", "--endpoint", srv.URL, "--json", mdPath}, &out, &errOut); err != nil {
		t.Fatalf("remote publish failed: %v", err)
	}
	if !strings.Contains(out.String(), "bafkreigocliremote") {
		t.Fatalf("unexpected publish output: %s", out.String())
	}

	out.Reset()
	if err := run([]string{"resolve", "--endpoint", srv.URL, "--json", "bafkreigocliremote"}, &out, &errOut); err != nil {
		t.Fatalf("resolve failed: %v", err)
	}
	if !strings.Contains(out.String(), "Remote Article") {
		t.Fatalf("unexpected resolve output: %s", out.String())
	}

	out.Reset()
	if err := run([]string{"health", "--endpoint", srv.URL}, &out, &errOut); err != nil {
		t.Fatalf("health failed: %v", err)
	}
	if !strings.Contains(out.String(), `"status": "ok"`) {
		t.Fatalf("unexpected health output: %s", out.String())
	}

	out.Reset()
	if err := run([]string{"node", "status", "--endpoint", srv.URL}, &out, &errOut); err != nil {
		t.Fatalf("node status failed: %v", err)
	}
	if !strings.Contains(out.String(), `"status":"online"`) {
		t.Fatalf("unexpected node status output: %s", out.String())
	}
}

func TestRemoteVerifyAndStandardHealthRoute(t *testing.T) {
	kp, err := pressprotocol.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}

	content := "# Remote Dispatch\n\nCryptographically bound body."
	title := "Remote Dispatch"
	tags := []string{"press", "go"}
	ts := "2026-12-19T10:00:00Z"
	cid := pressprotocol.CalculateDeterministicCIDv1([]byte(content))
	sig, err := pressprotocol.SignArticleV2(pressprotocol.SignableArticle{
		Title:     title,
		Tags:      tags,
		Timestamp: ts,
		Content:   content,
	}, kp.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}

	tamperBody := false
	var sawHealthPath string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			sawHealthPath = r.URL.Path
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"status":  "ok",
				"service": "pressprotocol-edge-worker",
			})
		case "/api/v1/resolve/" + cid:
			bodyToServe := content
			if tamperBody {
				bodyToServe = "Tampered body!"
			}
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"success":   true,
				"cid":       cid,
				"title":     title,
				"content":   bodyToServe,
				"tags":      tags,
				"timestamp": ts,
				"publisher": map[string]interface{}{
					"pubkey":     kp.PublicKey,
					"signature":  sig,
					"sigVersion": 2,
				},
			})
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var out, errOut bytes.Buffer
	if err := run([]string{"health", "--endpoint", srv.URL}, &out, &errOut); err != nil {
		t.Fatalf("health against /health failed: %v", err)
	}
	if sawHealthPath != "/health" || !strings.Contains(out.String(), "pressprotocol-edge-worker") {
		t.Fatalf("expected /health probe, got path=%q out=%s", sawHealthPath, out.String())
	}

	out.Reset()
	if err := run([]string{"verify", "--endpoint", srv.URL, "--json", cid}, &out, &errOut); err != nil {
		t.Fatalf("remote verify of valid signed article failed: %v", err)
	}
	if !strings.Contains(out.String(), `"valid": true`) || !strings.Contains(out.String(), `"signatureValid": true`) {
		t.Fatalf("expected valid remote verification output, got %s", out.String())
	}

	tamperBody = true
	out.Reset()
	if err := run([]string{"verify", "--endpoint", srv.URL, "--json", cid}, &out, &errOut); err == nil {
		t.Fatalf("expected remote verify to reject tampered content, got output: %s", out.String())
	}
}
