package pressprotocol

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNewClientTrimsTrailingSlashes(t *testing.T) {
	c := NewClient("https://node.example///", "secret-token")
	if c.endpoint != "https://node.example" {
		t.Fatalf("endpoint = %q, want %q", c.endpoint, "https://node.example")
	}
	if c.apiKey != "secret-token" {
		t.Fatalf("apiKey = %q, want %q", c.apiKey, "secret-token")
	}
	if c.httpClient == nil {
		t.Fatalf("expected non-nil httpClient")
	}
}

func TestClientPublishAndAuthHeaders(t *testing.T) {
	var seenPath string
	var seenAuth string
	var seenAPIKey string
	var seenBody PublishRawRequest

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		seenAPIKey = r.Header.Get("X-API-Key")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &seenBody)

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(PublishResponse{
			Success:   true,
			CID:       "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq",
			Title:     seenBody.Title,
			Tags:      seenBody.Tags,
			Timestamp: "2026-12-01T12:00:00Z",
		})
	}))
	defer srv.Close()

	client := NewClient(srv.URL+"/", "my-api-key")
	resp, err := client.PublishRaw(&PublishRawRequest{
		Title:   "Hello",
		Content: "hello",
		Tags:    []string{"press"},
	})
	if err != nil {
		t.Fatalf("PublishRaw failed: %v", err)
	}
	if seenPath != "/api/v1/publish/raw" {
		t.Fatalf("path = %q, want /api/v1/publish/raw", seenPath)
	}
	if seenAuth != "Bearer my-api-key" || seenAPIKey != "my-api-key" {
		t.Fatalf("unexpected auth headers: Authorization=%q X-API-Key=%q", seenAuth, seenAPIKey)
	}
	if !resp.Success || resp.CID == "" || resp.Title != "Hello" {
		t.Fatalf("unexpected response: %+v", resp)
	}
}

func TestClientPublishSignedResolveVerifyAndHealth(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "POST" && r.URL.Path == "/api/v1/publish/signed":
			if got := r.Header.Get("Authorization"); got != "" {
				t.Fatalf("expected empty Authorization header when apiKey is empty, got %q", got)
			}
			_ = json.NewEncoder(w).Encode(PublishResponse{
				Success: true,
				CID:     "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
				Title:   "Signed Dispatch",
			})
		case r.Method == "POST" && r.URL.Path == "/api/v1/verify":
			_ = json.NewEncoder(w).Encode(VerifyResponse{
				IsValid:        true,
				CIDMatches:     true,
				SignatureValid: true,
				Algorithm:      "Ed25519",
			})
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/api/v1/resolve/"):
			cid := strings.TrimPrefix(r.URL.Path, "/api/v1/resolve/")
			_ = json.NewEncoder(w).Encode(ResolveResponse{
				CID:     cid,
				Title:   "Resolved Article",
				Content: "Body text",
			})
		case r.Method == "GET" && r.URL.Path == "/api/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"status": "ok",
			})
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := NewClient(srv.URL, "")

	pub, err := client.PublishSigned(&PublishSignedRequest{
		Title:     "Signed Dispatch",
		Content:   "Body",
		Timestamp: "2026-12-01T12:00:00Z",
		PublicKey: "aa",
		Signature: "bb",
	})
	if err != nil || !pub.Success {
		t.Fatalf("PublishSigned failed: resp=%+v err=%v", pub, err)
	}

	ver, err := client.Verify(&VerifyRequest{
		Content:   "Body",
		PublicKey: "aa",
		Signature: "bb",
	})
	if err != nil || !ver.IsValid || !ver.SignatureValid {
		t.Fatalf("Verify failed: resp=%+v err=%v", ver, err)
	}

	res, err := client.Resolve("bafkrei123")
	if err != nil || res.CID != "bafkrei123" || res.Title != "Resolved Article" {
		t.Fatalf("Resolve failed: resp=%+v err=%v", res, err)
	}

	health, err := client.Health()
	if err != nil || health["status"] != "ok" {
		t.Fatalf("Health failed: resp=%+v err=%v", health, err)
	}
}

func TestClientPropagatesHTTPErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer srv.Close()

	client := NewClient(srv.URL, "bad")
	if _, err := client.PublishRaw(&PublishRawRequest{Title: "t", Content: "c"}); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("expected 401 error from PublishRaw, got %v", err)
	}
	if _, err := client.PublishSigned(&PublishSignedRequest{Title: "t", Content: "c"}); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("expected 401 error from PublishSigned, got %v", err)
	}
	if _, err := client.Resolve("bafkreimissing"); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("expected 401 error from Resolve, got %v", err)
	}
}
