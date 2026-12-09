/*
 * A fixed, throwaway ed25519 host key for the in-process ssh2 test servers (sftp-hostkey.test.ts,
 * sftp-connection-test.test.ts). ssh2's own `generateKeyPairSync` occasionally produces a key that
 * `parseKey` then rejects as "Malformed OpenSSH private key" (about 1 run in 13), which made those
 * tests flaky. This key is test-only, generated once with
 * `ssh-keygen -t ed25519 -N '' -C navette-test-hostkey -f <scratch>` and known to round-trip through
 * ssh2's parser. It is never used against a real host and must never be trusted anywhere.
 */
export const TEST_HOST_KEY_PRIVATE = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACATERG6/upsldo4pzOs7AwpsDhy12kuR1OKk/uDw62inAAAAJg4bxfsOG8X
7AAAAAtzc2gtZWQyNTUxOQAAACATERG6/upsldo4pzOs7AwpsDhy12kuR1OKk/uDw62inA
AAAEDEVCH2U+xaXQ+m8qEjMS0Ab+VX+gyRktjzTOQ13dvWKhMREbr+6myV2jinM6zsDCmw
OHLXaS5HU4qT+4PDraKcAAAAFG5hdmV0dGUtdGVzdC1ob3N0a2V5AQ==
-----END OPENSSH PRIVATE KEY-----
`;

/** SHA256 fingerprint of {@link TEST_HOST_KEY_PRIVATE}'s public half, as `hostKeyFingerprint` computes it. */
export const TEST_HOST_KEY_FINGERPRINT = 'SHA256:51O1t7CU8jnbrMWAD69lB2BMNipfWU1nntzbKdBdYQM';
