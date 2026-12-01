package pressprotocol

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"testing"
)

func TestBase32Encode(t *testing.T) {
	cases := []struct {
		input string
		want  string
	}{
		{"", ""},
		{"f", "my"},
		{"fo", "mzxq"},
		{"foo", "mzxw6"},
		{"foob", "mzxw6yq"},
		{"fooba", "mzxw6ytb"},
		{"foobar", "mzxw6ytboi"},
	}

	for _, tc := range cases {
		if got := Base32Encode([]byte(tc.input)); got != tc.want {
			t.Fatalf("Base32Encode(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestCalculateDeterministicCIDv1(t *testing.T) {
	cases := []struct {
		name    string
		content []byte
		want    string
	}{
		{
			name:    "empty",
			content: []byte{},
			want:    "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
		},
		{
			name:    "hello",
			content: []byte("hello"),
			want:    "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq",
		},
		{
			name:    "hello world",
			content: []byte("hello world"),
			want:    "bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e",
		},
	}

	for _, tc := range cases {
		got := CalculateDeterministicCIDv1(tc.content)
		if got != tc.want {
			t.Fatalf("%s: CalculateDeterministicCIDv1() = %q, want %q", tc.name, got, tc.want)
		}
		if again := CalculateDeterministicCIDv1(tc.content); again != got {
			t.Fatalf("%s: non-deterministic output: %q != %q", tc.name, again, got)
		}
	}

	a := CalculateDeterministicCIDv1([]byte("PressProtocol article v1"))
	b := CalculateDeterministicCIDv1([]byte("PressProtocol article v2"))
	if a == b {
		t.Fatalf("expected distinct content to yield distinct CIDs, both gave %q", a)
	}
}

func TestGenerateKeypairAndVerifyEd25519(t *testing.T) {
	kp1, err := GenerateKeypair()
	if err != nil {
		t.Fatalf("GenerateKeypair() failed: %v", err)
	}
	kp2, err := GenerateKeypair()
	if err != nil {
		t.Fatalf("second GenerateKeypair() failed: %v", err)
	}
	if kp1.PublicKey == kp2.PublicKey || kp1.PrivateKey == kp2.PrivateKey {
		t.Fatalf("expected unique random keypairs")
	}

	pubBytes, err := hex.DecodeString(kp1.PublicKey)
	if err != nil {
		t.Fatalf("PublicKey is not valid hex: %v", err)
	}
	privBytes, err := hex.DecodeString(kp1.PrivateKey)
	if err != nil {
		t.Fatalf("PrivateKey is not valid hex: %v", err)
	}
	if len(pubBytes) != ed25519.PublicKeySize {
		t.Fatalf("PublicKey byte length = %d, want %d", len(pubBytes), ed25519.PublicKeySize)
	}

	var priv ed25519.PrivateKey
	switch len(privBytes) {
	case ed25519.SeedSize:
		priv = ed25519.NewKeyFromSeed(privBytes)
	case ed25519.PrivateKeySize:
		priv = ed25519.PrivateKey(privBytes)
	default:
		t.Fatalf("unexpected PrivateKey byte length %d", len(privBytes))
	}

	msg := []byte("pressprotocol/sig/v2 test payload")
	sig := ed25519.Sign(priv, msg)
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), msg, sig) {
		t.Fatalf("expected Ed25519 signature to verify against generated public key")
	}

	// Cross-check with v2 protocol helpers
	derivedPub, err := PublicKeyFromPrivate(kp1.PrivateKey)
	if err != nil {
		t.Fatalf("PublicKeyFromPrivate failed: %v", err)
	}
	if derivedPub != kp1.PublicKey {
		t.Fatalf("PublicKeyFromPrivate() = %q, want %q", derivedPub, kp1.PublicKey)
	}
	article := SignableArticle{
		Title:     "Go SDK Unit Test",
		Tags:      []string{"go", "crypto"},
		Timestamp: "2026-12-01T12:00:00Z",
		Content:   "# Verifiable Press",
	}
	sigHex, err := SignArticleV2(article, kp1.PrivateKey)
	if err != nil {
		t.Fatalf("SignArticleV2 failed: %v", err)
	}
	v := VerifyPublication(article, kp1.PublicKey, sigHex, 0)
	if !v.IsValid || !v.SignatureValid || !v.ContentBound || v.Version != 2 || v.Status != "verified" {
		t.Fatalf("expected verified v2 publication, got %+v", v)
	}

	tampered := article
	tampered.Content = "# Tampered"
	vBad := VerifyPublication(tampered, kp1.PublicKey, sigHex, 0)
	if vBad.IsValid || vBad.SignatureValid || vBad.Status != "invalid" {
		t.Fatalf("expected invalid status on tampered content, got %+v", vBad)
	}
}

func TestCreateCanonicalPayload(t *testing.T) {
	payload, err := CreateCanonicalPayload("Canonical Title", []string{"news", "crypto"}, "2026-12-01T00:00:00Z")
	if err != nil {
		t.Fatalf("CreateCanonicalPayload failed: %v", err)
	}
	var parsed map[string]interface{}
	if err := json.Unmarshal([]byte(payload), &parsed); err != nil {
		t.Fatalf("payload is not valid JSON: %v", err)
	}
	if parsed["title"] != "Canonical Title" {
		t.Fatalf("unexpected title in canonical payload: %v", parsed["title"])
	}
	again, err := CreateCanonicalPayload("Canonical Title", []string{"news", "crypto"}, "2026-12-01T00:00:00Z")
	if err != nil {
		t.Fatalf("second CreateCanonicalPayload failed: %v", err)
	}
	if payload != again {
		t.Fatalf("expected deterministic payload, got %q vs %q", payload, again)
	}
}
