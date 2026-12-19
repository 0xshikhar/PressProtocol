const BASE32_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

pub fn base32_encode(data: &[u8]) -> String {
    let mut result = String::new();
    let mut bits: u32 = 0;
    let mut value: u32 = 0;

    for &byte in data {
        value = (value << 8) | (byte as u32);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            let idx = ((value >> bits) & 31) as usize;
            result.push(BASE32_ALPHABET[idx] as char);
        }
    }

    if bits > 0 {
        let idx = ((value << (5 - bits)) & 31) as usize;
        result.push(BASE32_ALPHABET[idx] as char);
    }

    result
}

pub fn calculate_deterministic_cidv1(content: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(content);
    let digest = hasher.finalize();

    // Binary layout: [0x01, 0x55, 0x12, 0x20, ...digest]
    let mut cid_bytes = Vec::with_capacity(4 + 32);
    cid_bytes.extend_from_slice(&[0x01, 0x55, 0x12, 0x20]);
    cid_bytes.extend_from_slice(&digest);

    format!("b{}", base32_encode(&cid_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc4648_unpadded_lowercase_base32() {
        assert_eq!(base32_encode(b""), "");
        assert_eq!(base32_encode(b"f"), "my");
        assert_eq!(base32_encode(b"fo"), "mzxq");
        assert_eq!(base32_encode(b"foo"), "mzxw6");
        assert_eq!(base32_encode(b"foob"), "mzxw6yq");
        assert_eq!(base32_encode(b"fooba"), "mzxw6ytb");
        assert_eq!(base32_encode(b"foobar"), "mzxw6ytboi");
    }

    #[test]
    fn deterministic_cidv1_matches_raw_sha256_multihash_vectors() {
        // Known IPFS CIDv1 (multibase 'b', version 1, codec raw 0x55, multihash sha2-256 0x12 0x20)
        assert_eq!(
            calculate_deterministic_cidv1(b""),
            "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"
        );
        assert_eq!(
            calculate_deterministic_cidv1(b"hello"),
            "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq"
        );
        assert_eq!(
            calculate_deterministic_cidv1(b"hello world"),
            "bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e"
        );
        // Same input is deterministic and distinct inputs yield distinct CIDs
        let cid_a = calculate_deterministic_cidv1(b"PressProtocol decentralized dispatch");
        let cid_b = calculate_deterministic_cidv1(b"PressProtocol decentralized dispatch!");
        assert!(cid_a.starts_with("bafkrei"));
        assert_eq!(cid_a.len(), 59);
        assert_ne!(cid_a, cid_b);
        assert_eq!(cid_a, calculate_deterministic_cidv1(b"PressProtocol decentralized dispatch"));
    }
}
