package pressprotocol

import (
	"unicode/utf8"
	"testing"
)

func FuzzBuildSigningPayloadV2(f *testing.F) {
	f.Add("Sovereign Reporting", "news,privacy", "2026-11-01T00:00:00Z", "<p>Hello world</p>")
	f.Add("Quote \"&\" \\ Slash", "", "2026-12-01T12:34:56Z", "Body with\nnewlines\tand control\x01")
	f.Add("", "a", "2026-01-01T00:00:00Z", "")

	f.Fuzz(func(t *testing.T, title, rawTags, timestamp, content string) {
		var tags []string
		if rawTags != "" {
			tags = []string{rawTags}
		}
		art := SignableArticle{
			Title:     title,
			Tags:      tags,
			Timestamp: timestamp,
			Content:   content,
		}
		payload := BuildSigningPayloadV2(art)
		if payload == "" || payload[0] != '{' || payload[len(payload)-1] != '}' {
			t.Fatalf("invalid canonical payload framing: %q", payload)
		}
		digest := ContentSHA256Hex(content)
		if len(digest) != 64 {
			t.Fatalf("unexpected digest length %d", len(digest))
		}
		if utf8.ValidString(payload) && len(payload) < 40 {
			t.Fatalf("payload unexpectedly short: %q", payload)
		}
	})
}

func FuzzVerifyPublication(f *testing.F) {
	f.Add("Title", "2026-11-01T00:00:00Z", "Content", "", "", 0)
	f.Add("Title", "2026-11-01T00:00:00Z", "Content", "deadbeef", "cafebabe", 2)
	f.Add(
		"Valid Title",
		"2026-10-18T12:00:00.000Z",
		"<p>Content</p>",
		"d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
		"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
		0,
	)

	f.Fuzz(func(t *testing.T, title, timestamp, content, pubHex, sigHex string, version int) {
		art := SignableArticle{
			Title:     title,
			Tags:      []string{"fuzz"},
			Timestamp: timestamp,
			Content:   content,
		}
		res := VerifyPublication(art, pubHex, sigHex, version)
		if res.IsValid && (res.Status != "verified" || !res.SignatureValid || !res.ContentBound) {
			t.Fatalf("invariant violation: %+v", res)
		}
	})
}
