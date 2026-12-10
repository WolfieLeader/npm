// Shared Web Crypto + compress-kit checks for workerd (Cloudflare Workers) and real Chromium.
// Each check returns (or resolves to) true, or throws.
import * as web from "cipher-kit/web-api";
import { compress, compressObj, decompress, decompressObj } from "compress-kit";

export const SECRET = "workers-check-secret-0123456789";
export const SECRET_V2 = "workers-check-secret-v2-9876543210";
export const TEXT = "héllo 🌍 from Node";
export const AAD = "record:42";
export const BINARY_PAYLOAD = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);

// cipher-kit's Node kit made these with SECRET, TEXT, AAD and BINARY_PAYLOAD. Matching them proves wire compatibility.
export const NODE_CIPHERTEXT = "LfauPBFy-U14u66O.dIrFjLnSPvrcVyC2ermqVr1JlWom.BMJqOuarcnSrMRdFX0zH3A.";
export const NODE_AAD_CIPHERTEXT = "bwFDMDrmXpcBI2WI.at7iOXFB2oE2Uc0f1RrYWHZXc-IV.sVlIpXfACZNedZIUviGrpA.";
export const NODE_BYTES_ENVELOPE = new Uint8Array([
  1, 0, 191, 37, 203, 204, 27, 18, 211, 50, 42, 181, 190, 97, 34, 189, 106, 127, 218, 165, 28, 98, 208, 76, 203, 239,
  145, 100, 181, 51, 253, 188, 137, 111, 84, 193,
]);
export const NODE_KEYRING_CIPHERTEXT = "v1.k1.ITHOJnO6Batw-pZ_.PjfMYGMzbYXBRDxQGds-kt8u2ftJ.fhmqndLJFOUZCU3uluxOsQ.";
export const NODE_KEYRING_BYTES_ENVELOPE = new Uint8Array([
  1, 2, 107, 49, 99, 214, 177, 175, 232, 82, 94, 5, 247, 171, 108, 116, 24, 251, 53, 178, 205, 198, 21, 71, 241, 130,
  42, 4, 171, 225, 128, 97, 46, 8, 58, 31, 154, 121,
]);

const NODE_SHA256_OF_ABC = "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0";
const RFC_4231_CASE_2_SHA256 = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";

/** Lowercase hex of a `Uint8Array`, for comparing what the native compare receives. */
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** Exact byte-for-byte equality for two `Uint8Array` instances. */
export function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Workers-only checks: native `crypto.subtle.timingSafeEqual` and AES-192-GCM (Chromium Web Crypto omits 192-bit AES). */
export const workersOnlyChecks = {
  "AES-192-GCM round trip": async () => {
    const key = await web.createSecretKey(SECRET, { algorithm: "aes192gcm" });
    return (await web.decrypt(await web.encrypt(TEXT, key), key)) === TEXT;
  },
  "verifyHmac accepts and rejects through workerd's native crypto.subtle.timingSafeEqual": async () => {
    const subtle = globalThis.crypto.subtle;
    const native = subtle.timingSafeEqual;
    const own = Object.getOwnPropertyDescriptor(subtle, "timingSafeEqual");
    if (typeof native !== "function") return false;
    const mac = await web.hmac("native compare", "key", { outputEncoding: "hex" });
    let seen = false;
    Object.defineProperty(subtle, "timingSafeEqual", {
      configurable: true,
      value: (a, b) => {
        if (toHex(a) === mac) seen = true;
        return native.call(subtle, a, b);
      },
    });
    try {
      const accepted = await web.verifyHmac("native compare", mac, "key", { inputEncoding: "hex" });
      const acceptedSeen = seen;
      seen = false;
      const tampered = `${mac.slice(0, -1)}${mac.endsWith("0") ? "1" : "0"}`;
      const refused = await web.verifyHmac("native compare", tampered, "key", { inputEncoding: "hex" });
      return accepted && acceptedSeen && !refused && seen;
    } finally {
      if (own) Object.defineProperty(subtle, "timingSafeEqual", own);
      else delete subtle.timingSafeEqual;
    }
  },
};

/** @type {Record<string, () => boolean | Promise<boolean>>} */
const checks = {
  "decrypts a Node ciphertext": async () =>
    (await web.decrypt(NODE_CIPHERTEXT, await web.createSecretKey(SECRET))) === TEXT,
  "decrypts a Node ciphertext made with additional data, and only with it": async () => {
    const key = await web.createSecretKey(SECRET);
    const right = await web.decrypt(NODE_AAD_CIPHERTEXT, key, { additionalData: AAD });
    const wrong = await web.tryDecrypt(NODE_AAD_CIPHERTEXT, key, { additionalData: "record:43" });
    const missing = await web.tryDecrypt(NODE_AAD_CIPHERTEXT, key);
    return right === TEXT && !wrong.success && !missing.success;
  },
  "additional data round trip, as a string and as bytes": async () => {
    const key = await web.createSecretKey(SECRET);
    const bytes = new TextEncoder().encode(AAD);
    return (
      (await web.decrypt(await web.encrypt(TEXT, key, { additionalData: AAD }), key, { additionalData: bytes })) ===
      TEXT
    );
  },
  "decrypts a Node binary envelope made with additional data, and only with it": async () => {
    const key = await web.createSecretKey(SECRET);
    const right = await web.decryptBytes(NODE_BYTES_ENVELOPE, key, { additionalData: AAD });
    const wrong = await web.tryDecryptBytes(NODE_BYTES_ENVELOPE, key, { additionalData: "record:43" });
    const missing = await web.tryDecryptBytes(NODE_BYTES_ENVELOPE, key);
    return bytesEqual(right, BINARY_PAYLOAD) && !wrong.success && !missing.success;
  },
  "encryptBytes / decryptBytes round trip for empty, binary, and sliced Uint8Array views": async () => {
    const key = await web.createSecretKey(SECRET);
    const empty = await web.decryptBytes(await web.encryptBytes(new Uint8Array(0), key), key);
    const backing = new Uint8Array([9, 9, 0x00, 0xff, 0x42, 0x80, 9, 9]);
    const view = backing.subarray(2, 6);
    const aadBacking = new TextEncoder().encode(`xx${AAD}yy`);
    const aadView = aadBacking.subarray(2, 2 + AAD.length);
    const sealed = await web.encryptBytes(view, key, { additionalData: aadView });
    const sealedLen = Number(sealed.byteLength);
    const padded = new Uint8Array(sealedLen + 4);
    padded.set(sealed, 2);
    const ok = await web.tryDecryptBytes(padded.subarray(2, 2 + sealedLen), key, { additionalData: AAD });
    const tampered = sealed.slice();
    tampered[sealedLen - 1] = (Number(tampered.at(-1)) + 1) % 256;
    const bad = await web.tryDecryptBytes(tampered, key, { additionalData: AAD });
    return empty.byteLength === 0 && ok.success && bytesEqual(ok.result, view) && !bad.success;
  },
  "decrypts Node keyring string and binary envelopes and reads getKeyId": async () => {
    const k1 = await web.createSecretKey(SECRET);
    const ring = web.createKeyring({ active: "k1", keys: { k1 } });
    const str = await web.decrypt(NODE_KEYRING_CIPHERTEXT, ring, { additionalData: AAD });
    const bytes = await web.decryptBytes(NODE_KEYRING_BYTES_ENVELOPE, ring, { additionalData: AAD });
    return (
      web.isWebKeyring(ring) &&
      web.getKeyId(NODE_KEYRING_CIPHERTEXT) === "k1" &&
      web.getKeyId(NODE_KEYRING_BYTES_ENVELOPE) === "k1" &&
      web.matchKeyringEncryptedPattern(NODE_KEYRING_CIPHERTEXT) &&
      str === TEXT &&
      bytesEqual(bytes, BINARY_PAYLOAD)
    );
  },
  "keyring rotation encrypts under new primary key, decrypts old key, and refuses unknown keyId": async () => {
    const k1 = await web.createSecretKey(SECRET, { algorithm: "aes128gcm" });
    const k2 = await web.createSecretKey(SECRET_V2, { algorithm: "aes256gcm" });
    const ringV1 = web.createKeyring({ active: "k1", keys: { k1 } });
    const ringV2 = web.createKeyring({ active: "k2", keys: { k1, k2 } });
    const ringOnlyV2 = web.createKeyring({ active: "k2", keys: { k2 } });
    const oldStr = await web.encrypt(TEXT, ringV1, { additionalData: AAD });
    const newStr = await web.encrypt(TEXT, ringV2, { additionalData: AAD });
    const oldBytes = await web.encryptBytes(BINARY_PAYLOAD, ringV1, { additionalData: AAD });
    const newBytes = await web.encryptBytes(BINARY_PAYLOAD, ringV2, { additionalData: AAD });
    const unknownStr = await web.tryDecrypt(oldStr, ringOnlyV2, { additionalData: AAD });
    const unknownBytes = await web.tryDecryptBytes(oldBytes, ringOnlyV2, { additionalData: AAD });
    const tamperedKid = await web.tryDecrypt(oldStr.replace("v1.k1.", "v1.k2."), ringV2, { additionalData: AAD });
    const assertions = [
      web.getKeyId(oldStr) === "k1",
      web.getKeyId(newStr) === "k2",
      web.getKeyId(oldBytes) === "k1",
      web.getKeyId(newBytes) === "k2",
      (await web.decrypt(oldStr, ringV2, { additionalData: AAD })) === TEXT,
      (await web.decrypt(newStr, ringV2, { additionalData: AAD })) === TEXT,
      bytesEqual(await web.decryptBytes(oldBytes, ringV2, { additionalData: AAD }), BINARY_PAYLOAD),
      bytesEqual(await web.decryptBytes(newBytes, ringV2, { additionalData: AAD }), BINARY_PAYLOAD),
      !unknownStr.success,
      !unknownBytes.success,
      !tamperedKid.success,
    ];
    return assertions.every(Boolean);
  },
  "hash matches Node": async () => (await web.hash("abc")) === NODE_SHA256_OF_ABC,
  "AES-128 and AES-256 GCM round trips": async () => {
    const algorithms = /** @type {const} */ (["aes128gcm", "aes256gcm"]);
    const results = await Promise.all(
      algorithms.map(async (algorithm) => {
        const key = await web.createSecretKey(SECRET, { algorithm });
        return (await web.decrypt(await web.encrypt(TEXT, key), key)) === TEXT;
      }),
    );
    return results.every(Boolean);
  },
  "encryptObj round trip": async () => {
    const key = await web.createSecretKey(SECRET);
    const back = await web.decryptObj(await web.encryptObj({ a: 1, b: ["x"] }, key), key);
    return JSON.stringify(back) === '{"a":1,"b":["x"]}';
  },
  "hashPassword at the deployed Workers PBKDF2 cap of 100,000 iterations": async () => {
    const { result, salt } = await web.hashPassword("correct horse", { iterations: 100_000 });
    return await web.verifyPassword("correct horse", result, salt, { iterations: 100_000 });
  },
  generateUuid: () => /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(web.generateUuid()),
  "generateUuid version 7": () => {
    const uuid = web.generateUuid({ version: 7 });
    const ms = Number.parseInt(uuid.replaceAll("-", "").slice(0, 12), 16);
    return /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(uuid) && ms <= Date.now() && ms > 0;
  },
  "hmac matches RFC 4231 test case 2 and verifies": async () => {
    const mac = await web.hmac("what do ya want for nothing?", "Jefe", { outputEncoding: "hex" });
    const verified = await web.verifyHmac("what do ya want for nothing?", mac, "Jefe", { inputEncoding: "hex" });
    return mac === RFC_4231_CASE_2_SHA256 && verified;
  },
  "verifyHmac rejects a truncated MAC": async () =>
    !(await web.verifyHmac("data", (await web.hmac("data", "key", { outputEncoding: "hex" })).slice(0, 2), "key", {
      inputEncoding: "hex",
    })),
  randomToken: () => /^[\w-]{43}$/.test(web.randomToken()) && /^[\da-f]{16}$/.test(web.randomToken(8, "hex")),
  randomCode: () => /^\d{6}$/.test(web.randomCode()) && /^\d{9}$/.test(web.randomCode(9)),
  "compress round trip": () => decompress(compress(TEXT.repeat(50))) === TEXT.repeat(50),
  "compressObj round trip": () => JSON.stringify(decompressObj(compressObj({ n: 1 }))) === '{"n":1}',
};

/**
 * Runs `checks` plus `extra` and returns structured lines and overall status.
 * @param {Record<string, () => boolean | Promise<boolean>>} extra
 */
export async function runChecks(extra = {}) {
  const lines = await Promise.all(
    Object.entries({ ...checks, ...extra }).map(async ([name, check]) => {
      try {
        return (await check()) ? `✔ ${name}` : `✖ ${name}: returned false`;
      } catch (error) {
        return `✖ ${name}: threw ${String(error)}`;
      }
    }),
  );
  return { ok: !lines.some((line) => line.startsWith("✖")), lines };
}

/**
 * Runs `checks` plus `extra`, prints one line per check, and throws when any fails, so `workerd test` fails.
 * @param {Record<string, () => boolean | Promise<boolean>>} extra
 */
export async function run(extra = {}) {
  const { ok, lines } = await runChecks(extra);
  console.log(lines.join("\n"));
  if (!ok) throw new Error("A Workers check failed");
}
