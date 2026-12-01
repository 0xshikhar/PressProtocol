import json
import unittest

from pressprotocol.crypto import (
    base32_encode,
    calculate_deterministic_cidv1,
    create_canonical_payload,
)
from pressprotocol.protocol import (
    SIGNATURE_PROTOCOL_V2,
    build_signing_payload_v2,
    canonicalize_json,
    public_key_from_private,
    sign_article_v2,
    verify_publication,
)

TEST_SEED_HEX = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
TEST_PUB_HEX = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"


class CryptoAndProtocolTests(unittest.TestCase):
    def test_base32_encode_rfc4648_vectors(self) -> None:
        vectors = [
            (b"", ""),
            (b"f", "my"),
            (b"fo", "mzxq"),
            (b"foo", "mzxw6"),
            (b"foob", "mzxw6yq"),
            (b"fooba", "mzxw6ytb"),
            (b"foobar", "mzxw6ytboi"),
        ]
        for raw, expected in vectors:
            self.assertEqual(base32_encode(raw), expected)

    def test_deterministic_cidv1_vectors(self) -> None:
        self.assertEqual(
            calculate_deterministic_cidv1(""),
            "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        )
        self.assertEqual(
            calculate_deterministic_cidv1("hello"),
            "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq",
        )
        self.assertEqual(
            calculate_deterministic_cidv1(b"hello world"),
            "bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e",
        )
        cid_a = calculate_deterministic_cidv1("Dispatch A")
        cid_b = calculate_deterministic_cidv1("Dispatch B")
        self.assertNotEqual(cid_a, cid_b)
        self.assertEqual(cid_a, calculate_deterministic_cidv1(b"Dispatch A"))

    def test_canonical_json_and_legacy_payload(self) -> None:
        payload = build_signing_payload_v2(
            title='Quote "check"',
            tags=["zebra", "alpha"],
            timestamp="2026-12-01T12:00:00Z",
            content="Body text",
        )
        parsed = json.loads(payload)
        self.assertEqual(parsed["proto"], SIGNATURE_PROTOCOL_V2)
        self.assertEqual(parsed["tags"], ["zebra", "alpha"])
        self.assertEqual(
            list(parsed.keys()),
            ["contentSha256", "proto", "tags", "timestamp", "title"],
        )

        legacy = create_canonical_payload("Title", ["z", "a"], "2026-12-01T00:00:00Z")
        self.assertEqual(json.loads(legacy)["tags"], ["a", "z"])
        self.assertEqual(canonicalize_json({"b": 1, "a": 2}), '{"a":2,"b":1}')

    def test_ed25519_sign_and_verify_positive_and_negative(self) -> None:
        self.assertEqual(public_key_from_private(TEST_SEED_HEX), TEST_PUB_HEX)

        title = "Sovereign Python SDK Dispatch"
        tags = ["python", "privacy"]
        ts = "2026-12-01T12:00:00Z"
        content = "# Independent Verification\n\nAuthenticated article body."

        sig = sign_article_v2(title, tags, ts, content, TEST_SEED_HEX)
        res = verify_publication(title, tags, ts, content, TEST_PUB_HEX, sig, sig_version=2)
        self.assertEqual(res["status"], "verified")
        self.assertTrue(res["isValid"])
        self.assertTrue(res["signatureValid"])
        self.assertTrue(res["contentBound"])
        self.assertEqual(res["version"], 2)

        # Forged / tampered content
        tampered = verify_publication(title, tags, ts, content + " ", TEST_PUB_HEX, sig)
        self.assertEqual(tampered["status"], "invalid")
        self.assertFalse(tampered["isValid"])

        # Wrong public key
        wrong_pk = "00" * 32
        wrong_key_res = verify_publication(title, tags, ts, content, wrong_pk, sig)
        self.assertEqual(wrong_key_res["status"], "invalid")
        self.assertFalse(wrong_key_res["isValid"])

        # Missing timestamp is invalid even if signature over empty timestamp was created
        empty_ts_sig = sign_article_v2(title, tags, "", content, TEST_SEED_HEX)
        self.assertEqual(
            verify_publication(title, tags, "", content, TEST_PUB_HEX, empty_ts_sig)["status"],
            "invalid",
        )

        # Unsigned and malformed states
        self.assertEqual(
            verify_publication(title, tags, ts, content, TEST_PUB_HEX, "unsigned")["status"],
            "unsigned",
        )
        self.assertEqual(
            verify_publication(title, tags, ts, content, "abcd", "1234")["status"],
            "malformed",
        )


if __name__ == "__main__":
    unittest.main()
