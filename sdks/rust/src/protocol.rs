//! PressProtocol signature protocol v2.
//!
//! Ed25519 over the RFC 8785 (JCS) canonical JSON of
//! `{"proto":"pressprotocol/sig/v2","title","tags","timestamp","contentSha256"}`,
//! which binds the article body via its SHA-256 digest. v1 (metadata-only) signatures are
//! verify-only and reported as `Legacy`, never `Verified`.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};

pub const SIGNATURE_PROTOCOL_V2: &str = "pressprotocol/sig/v2";

#[derive(Debug, Clone)]
pub struct SignableArticle<'a> {
    pub title: &'a str,
    pub tags: &'a [String],
    pub timestamp: &'a str,
    pub content: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureStatus {
    Verified,
    Legacy,
    Invalid,
    Unsigned,
    Malformed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PublicationVerification {
    pub status: SignatureStatus,
    /// True only when the signature is valid and covers the article body (v2).
    pub is_valid: bool,
    pub signature_valid: bool,
    pub version: Option<u8>,
}

impl PublicationVerification {
    fn of(status: SignatureStatus) -> Self {
        let (is_valid, signature_valid, version) = match status {
            SignatureStatus::Verified => (true, true, Some(2)),
            SignatureStatus::Legacy => (false, true, Some(1)),
            _ => (false, false, None),
        };
        Self { status, is_valid, signature_valid, version }
    }
}

/// Encodes a string exactly like ECMAScript `JSON.stringify` (RFC 8785 string rules).
fn jcs_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn jcs_string_array(values: &[String]) -> String {
    let parts: Vec<String> = values.iter().map(|v| jcs_string(v)).collect();
    format!("[{}]", parts.join(","))
}

pub fn content_sha256_hex(content: &str) -> String {
    hex::encode(Sha256::digest(content.as_bytes()))
}

/// Canonical v2 message (keys in sorted order: contentSha256, proto, tags, timestamp, title).
pub fn build_signing_payload_v2(a: &SignableArticle) -> String {
    format!(
        "{{\"contentSha256\":{},\"proto\":{},\"tags\":{},\"timestamp\":{},\"title\":{}}}",
        jcs_string(&content_sha256_hex(a.content)),
        jcs_string(SIGNATURE_PROTOCOL_V2),
        jcs_string_array(a.tags),
        jcs_string(a.timestamp),
        jcs_string(a.title),
    )
}

fn legacy_payloads_v1(a: &SignableArticle) -> [String; 2] {
    let tags = jcs_string_array(a.tags);
    [
        format!("{{\"title\":{},\"tags\":{},\"timestamp\":{}}}", jcs_string(a.title), tags, jcs_string(a.timestamp)),
        format!("{{\"tags\":{},\"timestamp\":{},\"title\":{}}}", tags, jcs_string(a.timestamp), jcs_string(a.title)),
    ]
}

fn signing_key(private_key_hex: &str) -> Result<SigningKey, String> {
    let bytes = hex::decode(private_key_hex).map_err(|e| e.to_string())?;
    let seed: [u8; 32] = bytes
        .get(..32)
        .filter(|_| bytes.len() == 32 || bytes.len() == 64)
        .and_then(|s| s.try_into().ok())
        .ok_or("private key must be a 32-byte seed or 64-byte key in hex")?;
    Ok(SigningKey::from_bytes(&seed))
}

pub fn public_key_from_private(private_key_hex: &str) -> Result<String, String> {
    Ok(hex::encode(signing_key(private_key_hex)?.verifying_key().to_bytes()))
}

pub fn sign_article_v2(a: &SignableArticle, private_key_hex: &str) -> Result<String, String> {
    let key = signing_key(private_key_hex)?;
    Ok(hex::encode(key.sign(build_signing_payload_v2(a).as_bytes()).to_bytes()))
}

fn decode_fixed<const N: usize>(value: &str) -> Option<[u8; N]> {
    hex::decode(value).ok()?.try_into().ok()
}

/// Verifies an article signature. `sig_version` may be `None`, `Some(1)` or `Some(2)`.
pub fn verify_publication(
    a: &SignableArticle,
    public_key_hex: &str,
    signature_hex: &str,
    sig_version: Option<u8>,
) -> PublicationVerification {
    if public_key_hex.is_empty() || signature_hex.is_empty() || signature_hex == "unsigned" {
        return PublicationVerification::of(SignatureStatus::Unsigned);
    }
    let (Some(pk), Some(sig)) = (decode_fixed::<32>(public_key_hex), decode_fixed::<64>(signature_hex)) else {
        return PublicationVerification::of(SignatureStatus::Malformed);
    };
    if a.timestamp.is_empty() {
        return PublicationVerification::of(SignatureStatus::Invalid);
    }
    let Ok(key) = VerifyingKey::from_bytes(&pk) else {
        return PublicationVerification::of(SignatureStatus::Invalid);
    };
    let signature = Signature::from_bytes(&sig);
    let verify = |message: &str| key.verify(message.as_bytes(), &signature).is_ok();

    if sig_version != Some(1) && verify(&build_signing_payload_v2(a)) {
        return PublicationVerification::of(SignatureStatus::Verified);
    }
    if sig_version != Some(2) && legacy_payloads_v1(a).iter().any(|p| verify(p)) {
        return PublicationVerification::of(SignatureStatus::Legacy);
    }
    PublicationVerification::of(SignatureStatus::Invalid)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_SEED_HEX: &str =
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
    const TEST_PUB_HEX: &str =
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

    #[test]
    fn derives_expected_ed25519_public_key_from_32_and_64_byte_keys() {
        assert_eq!(public_key_from_private(TEST_SEED_HEX).unwrap(), TEST_PUB_HEX);
        let extended_hex = format!("{TEST_SEED_HEX}{TEST_PUB_HEX}");
        assert_eq!(public_key_from_private(&extended_hex).unwrap(), TEST_PUB_HEX);
        assert!(public_key_from_private("abcd").is_err());
        assert!(public_key_from_private("not-hex").is_err());
    }

    #[test]
    fn sign_and_verify_detects_tampering_and_forgeries() {
        let tags = vec!["whistleblower".to_string(), "foss".to_string()];
        let article = SignableArticle {
            title: "Line 1 \"quote\" \\ backslash\n\tCafé",
            tags: &tags,
            timestamp: "2026-12-01T12:00:00Z",
            content: "# Sovereign Press\n\nCryptographically bound body.",
        };

        let sig = sign_article_v2(&article, TEST_SEED_HEX).unwrap();
        let ok = verify_publication(&article, TEST_PUB_HEX, &sig, Some(2));
        assert_eq!(ok.status, SignatureStatus::Verified);
        assert!(ok.is_valid);
        assert!(ok.signature_valid);
        assert_eq!(ok.version, Some(2));

        // Body tampering must invalidate signature
        let tampered_body = SignableArticle { content: "# Sovereign Press\n\nTampered.", ..article };
        let res_body = verify_publication(&tampered_body, TEST_PUB_HEX, &sig, None);
        assert_eq!(res_body.status, SignatureStatus::Invalid);
        assert!(!res_body.is_valid);

        // Title tampering must invalidate signature
        let tampered_title = SignableArticle { title: "Tampered", ..article };
        assert_eq!(
            verify_publication(&tampered_title, TEST_PUB_HEX, &sig, None).status,
            SignatureStatus::Invalid
        );

        // Wrong public key must invalidate signature
        let wrong_pub = "0000000000000000000000000000000000000000000000000000000000000000";
        assert_eq!(
            verify_publication(&article, wrong_pub, &sig, None).status,
            SignatureStatus::Invalid
        );

        // Requiring legacy v1 on a v2 signature fails verification
        assert_eq!(
            verify_publication(&article, TEST_PUB_HEX, &sig, Some(1)).status,
            SignatureStatus::Invalid
        );

        // Empty timestamp is always invalid
        let empty_ts = SignableArticle { timestamp: "", ..article };
        let empty_sig = sign_article_v2(&empty_ts, TEST_SEED_HEX).unwrap();
        assert_eq!(
            verify_publication(&empty_ts, TEST_PUB_HEX, &empty_sig, None).status,
            SignatureStatus::Invalid
        );
    }

    #[test]
    fn unsigned_and_malformed_inputs_return_distinct_statuses() {
        let tags: Vec<String> = vec![];
        let article = SignableArticle {
            title: "Notice",
            tags: &tags,
            timestamp: "2026-12-01T12:00:00Z",
            content: "body",
        };
        assert_eq!(
            verify_publication(&article, TEST_PUB_HEX, "unsigned", None).status,
            SignatureStatus::Unsigned
        );
        assert_eq!(
            verify_publication(&article, "", "deadbeef", None).status,
            SignatureStatus::Unsigned
        );
        assert_eq!(
            verify_publication(&article, TEST_PUB_HEX, "deadbeef", None).status,
            SignatureStatus::Malformed
        );
    }
}
