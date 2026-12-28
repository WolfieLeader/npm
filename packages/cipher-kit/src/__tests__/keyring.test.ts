import { describe, expect, test } from "vitest";

import {
  getKeyId,
  KEYRING_ENCRYPTED_REGEX,
  matchEncryptedPattern,
  matchKeyringEncryptedPattern,
  nodeKit,
  webKit,
} from "~/export.js";
import type { KeyringInput, NodeKeyring, NodeSecretKey, WebKeyring, WebSecretKey } from "~/export.js";

import { data, failure, runtimeFailure, secret, smallObj } from "./__helpers__.js";

const secretA = `${secret}-key-A`;
const secretB = `${secret}-key-B`;
const secretC = `${secret}-key-C`;

const nodeKeyA = nodeKit.createSecretKey(secretA);
const nodeKeyB = nodeKit.createSecretKey(secretB);
const nodeKeyC = nodeKit.createSecretKey(secretC);

const webKeysPromise = Promise.all([
  webKit.createSecretKey(secretA),
  webKit.createSecretKey(secretB),
  webKit.createSecretKey(secretC),
]);

const binaryPayload = new Uint8Array([0x00, 0x11, 0x22, 0xff, 0xfe, 0x80]);

describe("Keyring creation & validation", () => {
  test("creates frozen, null-prototype keyrings and passes type guards", async () => {
    const [webKeyA, webKeyB] = await webKeysPromise;
    const rawNodeKeys: Record<string, NodeSecretKey> = { "2026-01": nodeKeyA, "2026-02": nodeKeyB };
    const nodeRing = nodeKit.createKeyring({ active: "2026-02", keys: rawNodeKeys });
    expect(nodeKit.isNodeKeyring(nodeRing)).toBe(true);
    expect(webKit.isWebKeyring(nodeRing)).toBe(false);
    expect(nodeRing.platform).toBe("node");
    expect(nodeRing.active).toBe("2026-02");
    expect(Object.isFrozen(nodeRing)).toBe(true);
    expect(Object.isFrozen(nodeRing.keys)).toBe(true);
    expect(Object.getPrototypeOf(nodeRing.keys)).toBeNull();

    // Mutating caller's original keys object has no effect on the created keyring
    rawNodeKeys["2026-03"] = nodeKeyC;
    Reflect.deleteProperty(rawNodeKeys, "2026-02");
    expect("2026-03" in nodeRing.keys).toBe(false);
    expect("2026-02" in nodeRing.keys).toBe(true);

    const webRing = webKit.createKeyring({ active: "prod:v1", keys: { "prod:v1": webKeyA, "prod:v2": webKeyB } });
    expect(webKit.isWebKeyring(webRing)).toBe(true);
    expect(nodeKit.isNodeKeyring(webRing)).toBe(false);
    expect(Object.isFrozen(webRing)).toBe(true);
    expect(Object.getPrototypeOf(webRing.keys)).toBeNull();
  });

  test("rejects invalid keyring inputs, banned key IDs, missing active key, and cross-platform keys", async () => {
    const [webKeyA] = await webKeysPromise;

    for (const badInput of [null, 42, "str", [], { active: "k1" }, { keys: { k1: nodeKeyA } }]) {
      expect(nodeKit.tryCreateKeyring(badInput as unknown as KeyringInput<NodeSecretKey>).success).toBe(false);
      expect(webKit.tryCreateKeyring(badInput as unknown as KeyringInput<WebSecretKey>).success).toBe(false);
    }

    // Active not in keys
    expect(nodeKit.tryCreateKeyring({ active: "k2", keys: { k1: nodeKeyA } })).toStrictEqual(
      failure("node createKeyring: Active key ID not found in keys", "The active key ID must exist in the keys map"),
    );
    expect(webKit.tryCreateKeyring({ active: "k2", keys: { k1: webKeyA } })).toStrictEqual(
      failure("web createKeyring: Active key ID not found in keys", "The active key ID must exist in the keys map"),
    );

    // Invalid and banned key IDs
    const badIds = ["", "a.b", "a b", "k/1", "a".repeat(65), "café", "__proto__", "constructor", "prototype"];
    for (const badId of badIds) {
      const keysObj: Record<string, NodeSecretKey> = {};
      Object.defineProperty(keysObj, badId, { value: nodeKeyA, enumerable: true, configurable: true });
      expect(nodeKit.tryCreateKeyring({ active: badId, keys: keysObj }).success, badId).toBe(false);
      expect(
        nodeKit.tryCreateKeyring({ active: "k1", keys: { ...keysObj, k1: nodeKeyA } }).success,
        `entry:${badId}`,
      ).toBe(false);
    }

    // Empty keys map and >256 keys
    expect(nodeKit.tryCreateKeyring({ active: "k1", keys: {} }).success).toBe(false);
    const tooMany: Record<string, NodeSecretKey> = {};
    for (let i = 0; i < 257; i += 1) tooMany[`k${i}`] = nodeKeyA;
    expect(nodeKit.tryCreateKeyring({ active: "k0", keys: tooMany }).success).toBe(false);

    // Cross-platform key rejected
    expect(nodeKit.tryCreateKeyring({ active: "k1", keys: { k1: webKeyA as unknown as NodeSecretKey } }).success).toBe(
      false,
    );
    expect(webKit.tryCreateKeyring({ active: "k1", keys: { k1: nodeKeyA as unknown as WebSecretKey } }).success).toBe(
      false,
    );

    // Forged keyring rejected by type guards (including non-enumerable active key bypass attempt)
    const forgedNode = { platform: "node", active: "k1", keys: { k1: {} } };
    expect(nodeKit.isNodeKeyring(forgedNode)).toBe(false);
    expect(webKit.isWebKeyring({ platform: "web", active: "k1", keys: { k1: {} } })).toBe(false);

    const nonEnumNodeKeys: Record<string, unknown> = { k1: nodeKeyA };
    Object.defineProperty(nonEnumNodeKeys, "bad", { value: {}, enumerable: false });
    expect(nodeKit.isNodeKeyring({ platform: "node", active: "bad", keys: nonEnumNodeKeys })).toBe(false);

    const nonEnumWebKeys: Record<string, unknown> = { k1: webKeyA };
    Object.defineProperty(nonEnumWebKeys, "bad", { value: {}, enumerable: false });
    expect(webKit.isWebKeyring({ platform: "web", active: "bad", keys: nonEnumWebKeys })).toBe(false);
  });
});

describe("Keyring rotation (zero-downtime across strings, objects, and bytes)", () => {
  test("encrypt with key A, rotate active to key B, decrypt both A and B on Node and Web", async () => {
    const [webKeyA, webKeyB] = await webKeysPromise;

    const nodeRing1 = nodeKit.createKeyring({ active: "k1", keys: { k1: nodeKeyA } });
    const nodeRing2 = nodeKit.createKeyring({ active: "k2", keys: { k1: nodeKeyA, k2: nodeKeyB } });
    const webRing1 = webKit.createKeyring({ active: "k1", keys: { k1: webKeyA } });
    const webRing2 = webKit.createKeyring({ active: "k2", keys: { k1: webKeyA, k2: webKeyB } });

    // String encryption
    const strFromA = nodeKit.encrypt(data, nodeRing1, { additionalData: "row:1" });
    const strFromB = await webKit.encrypt(data, webRing2, { additionalData: "row:2" });

    expect(matchKeyringEncryptedPattern(strFromA)).toBe(true);
    expect(KEYRING_ENCRYPTED_REGEX.test(strFromA)).toBe(true);
    expect(matchEncryptedPattern(strFromA)).toBe(false);
    expect(getKeyId(strFromA)).toBe("k1");
    expect(getKeyId(strFromB)).toBe("k2");

    // Both old (k1) and new (k2) decrypt seamlessly with rotated ring2 on both platforms
    expect(nodeKit.decrypt(strFromA, nodeRing2, { additionalData: "row:1" })).toBe(data);
    expect(await webKit.decrypt(strFromA, webRing2, { additionalData: "row:1" })).toBe(data);
    expect(nodeKit.decrypt(strFromB, nodeRing2, { additionalData: "row:2" })).toBe(data);
    expect(await webKit.decrypt(strFromB, webRing2, { additionalData: "row:2" })).toBe(data);

    // Object encryption
    const objFromA = await webKit.encryptObj(smallObj, webRing1);
    const objFromB = nodeKit.encryptObj(smallObj, nodeRing2);
    expect(getKeyId(objFromA)).toBe("k1");
    expect(getKeyId(objFromB)).toBe("k2");
    expect(nodeKit.decryptObj(objFromA, nodeRing2)).toStrictEqual(smallObj);
    expect(await webKit.decryptObj(objFromA, webRing2)).toStrictEqual(smallObj);
    expect(nodeKit.decryptObj(objFromB, nodeRing2)).toStrictEqual(smallObj);
    expect(await webKit.decryptObj(objFromB, webRing2)).toStrictEqual(smallObj);

    // Binary encryption
    const binFromA = nodeKit.encryptBytes(binaryPayload, nodeRing1, { additionalData: "bin:1" });
    const binFromB = await webKit.encryptBytes(binaryPayload, webRing2, { additionalData: "bin:2" });
    expect(getKeyId(binFromA)).toBe("k1");
    expect(getKeyId(binFromB)).toBe("k2");
    expect(nodeKit.decryptBytes(binFromA, nodeRing2, { additionalData: "bin:1" })).toStrictEqual(binaryPayload);
    expect(await webKit.decryptBytes(binFromA, webRing2, { additionalData: "bin:1" })).toStrictEqual(binaryPayload);
    expect(nodeKit.decryptBytes(binFromB, nodeRing2, { additionalData: "bin:2" })).toStrictEqual(binaryPayload);
    expect(await webKit.decryptBytes(binFromB, webRing2, { additionalData: "bin:2" })).toStrictEqual(binaryPayload);

    // Empty binary payload with keyring
    const emptyBin = await webKit.encryptBytes(new Uint8Array(0), webRing1);
    expect(getKeyId(emptyBin)).toBe("k1");
    expect(nodeKit.decryptBytes(emptyBin, nodeRing2)).toStrictEqual(new Uint8Array(0));
  });

  test("algorithm agility: rotate from aes128gcm to aes256gcm in the same keyring", async () => {
    const n128 = nodeKit.createSecretKey(secretA, { algorithm: "aes128gcm" });
    const n256 = nodeKit.createSecretKey(secretB, { algorithm: "aes256gcm" });
    const w128 = await webKit.createSecretKey(secretA, { algorithm: "aes128gcm" });
    const w256 = await webKit.createSecretKey(secretB, { algorithm: "aes256gcm" });

    const nOld = nodeKit.createKeyring({ active: "legacy-128", keys: { "legacy-128": n128 } });
    const nMigrated = nodeKit.createKeyring({
      active: "pq-256",
      keys: { "legacy-128": n128, "pq-256": n256 },
    });
    const wMigrated = webKit.createKeyring({
      active: "pq-256",
      keys: { "legacy-128": w128, "pq-256": w256 },
    });

    const oldStr = nodeKit.encrypt(data, nOld);
    const oldBin = nodeKit.encryptBytes(binaryPayload, nOld);
    const newStr = await webKit.encrypt(data, wMigrated);
    const newBin = await webKit.encryptBytes(binaryPayload, wMigrated);

    expect(nodeKit.decrypt(oldStr, nMigrated)).toBe(data);
    expect(await webKit.decrypt(oldStr, wMigrated)).toBe(data);
    expect(nodeKit.decrypt(newStr, nMigrated)).toBe(data);
    expect(nodeKit.decryptBytes(oldBin, nMigrated)).toStrictEqual(binaryPayload);
    expect(await webKit.decryptBytes(oldBin, wMigrated)).toStrictEqual(binaryPayload);
    expect(nodeKit.decryptBytes(newBin, nMigrated)).toStrictEqual(binaryPayload);
  });

  test("Cross-platform: string keyring envelopes round-trip across all encodings", async () => {
    const [webKeyA] = await webKeysPromise;
    const nodeRing = nodeKit.createKeyring({ active: "app:2026_01", keys: { "app:2026_01": nodeKeyA } });
    const webRing = webKit.createKeyring({ active: "app:2026_01", keys: { "app:2026_01": webKeyA } });

    for (const encoding of ["base64url", "base64", "hex"] as const) {
      const fromNode = nodeKit.encrypt(data, nodeRing, { outputEncoding: encoding, additionalData: "enc" });
      expect(await webKit.decrypt(fromNode, webRing, { inputEncoding: encoding, additionalData: "enc" })).toBe(data);

      const fromWeb = await webKit.encrypt(data, webRing, { outputEncoding: encoding, additionalData: "enc" });
      expect(nodeKit.decrypt(fromWeb, nodeRing, { inputEncoding: encoding, additionalData: "enc" })).toBe(data);
    }
  });
});

describe("Keyring security & tamper rejection", () => {
  test("rejects unknown key ID without echoing it", async () => {
    const [webKeyA] = await webKeysPromise;
    const ringWithB = nodeKit.createKeyring({ active: "secret-kid-B", keys: { "secret-kid-B": nodeKeyB } });
    const ringOnlyA = nodeKit.createKeyring({ active: "k1", keys: { k1: nodeKeyA } });
    const webRingOnlyA = webKit.createKeyring({ active: "k1", keys: { k1: webKeyA } });

    const strB = nodeKit.encrypt(data, ringWithB);
    const binB = nodeKit.encryptBytes(binaryPayload, ringWithB);

    const nStr = nodeKit.tryDecrypt(strB, ringOnlyA);
    const wStr = await webKit.tryDecrypt(strB, webRingOnlyA);
    const nBin = nodeKit.tryDecryptBytes(binB, ringOnlyA);
    const wBin = await webKit.tryDecryptBytes(binB, webRingOnlyA);

    expect(nStr).toStrictEqual(
      failure("node decrypt: Unknown key ID", "The ciphertext key ID was not found in the keyring"),
    );
    expect(wStr).toStrictEqual(
      failure("web decrypt: Unknown key ID", "The ciphertext key ID was not found in the keyring"),
    );
    expect(nBin).toStrictEqual(
      failure("node decryptBytes: Unknown key ID", "The ciphertext key ID was not found in the keyring"),
    );
    expect(wBin).toStrictEqual(
      failure("web decryptBytes: Unknown key ID", "The ciphertext key ID was not found in the keyring"),
    );
    expect(JSON.stringify(nStr)).not.toContain("secret-kid-B");
    expect(JSON.stringify(wBin)).not.toContain("secret-kid-B");
  });

  test("rejects tampered key ID even when both key IDs hold identical key material", async () => {
    const [webKeyA] = await webKeysPromise;
    // Two distinct key IDs wrapping the exact same underlying key bytes:
    // ONLY AAD binding of `kid` stops this header swap attack!
    const nodeRing = nodeKit.createKeyring({ active: "k1", keys: { k1: nodeKeyA, k2: nodeKeyA } });
    const webRing = webKit.createKeyring({ active: "k1", keys: { k1: webKeyA, k2: webKeyA } });

    const strEnc = nodeKit.encrypt(data, nodeRing);
    const tamperedStr = strEnc.replace(/^v1\.k1\./, "v1.k2.");
    expect(getKeyId(tamperedStr)).toBe("k2");
    expect(nodeKit.tryDecrypt(tamperedStr, nodeRing)).toStrictEqual(
      failure("node decrypt: Failed to decrypt data", "Unsupported state or unable to authenticate data"),
    );
    expect(await webKit.tryDecrypt(tamperedStr, webRing)).toStrictEqual(
      runtimeFailure("web decrypt: Failed to decrypt data"),
    );

    const binEnc = nodeKit.encryptBytes(binaryPayload, nodeRing);
    const tamperedBin = new Uint8Array(binEnc);
    // Byte 0 = 1, Byte 1 = 2 (len of "k1"), Byte 2 = 'k' (0x6b), Byte 3 = '1' (0x31) -> '2' (0x32)
    tamperedBin[3] = 0x32;
    expect(getKeyId(tamperedBin)).toBe("k2");
    expect(nodeKit.tryDecryptBytes(tamperedBin, nodeRing)).toStrictEqual(
      failure("node decryptBytes: Failed to decrypt data", "Unsupported state or unable to authenticate data"),
    );
    expect(await webKit.tryDecryptBytes(tamperedBin, webRing)).toStrictEqual(
      runtimeFailure("web decryptBytes: Failed to decrypt data"),
    );
  });

  test("rejects cross-mode decryption (single key vs keyring) and unsupported envelope versions", async () => {
    const [webKeyA] = await webKeysPromise;
    const nodeRing = nodeKit.createKeyring({ active: "k1", keys: { k1: nodeKeyA } });
    const webRing = webKit.createKeyring({ active: "k1", keys: { k1: webKeyA } });

    const legacyStr = nodeKit.encrypt(data, nodeKeyA);
    const ringStr = nodeKit.encrypt(data, nodeRing);
    const singleBin = nodeKit.encryptBytes(binaryPayload, nodeKeyA);
    const ringBin = nodeKit.encryptBytes(binaryPayload, nodeRing);

    expect(getKeyId(legacyStr)).toBeNull();
    expect(getKeyId(singleBin)).toBeNull();

    // Keyring given legacy / single-key ciphertext
    expect(nodeKit.tryDecrypt(legacyStr, nodeRing).error?.message).toBe(
      "node decrypt: Keyring requires a versioned ciphertext",
    );
    expect((await webKit.tryDecrypt(legacyStr, webRing)).error?.message).toBe(
      "web decrypt: Keyring requires a versioned ciphertext",
    );
    expect(nodeKit.tryDecryptBytes(singleBin, nodeRing).error?.message).toBe(
      "node decryptBytes: Keyring requires a versioned ciphertext",
    );
    expect((await webKit.tryDecryptBytes(singleBin, webRing)).error?.message).toBe(
      "web decryptBytes: Keyring requires a versioned ciphertext",
    );

    // Single key given keyring ciphertext
    expect(nodeKit.tryDecrypt(ringStr, nodeKeyA).error?.message).toBe(
      "node decrypt: Versioned ciphertext requires a keyring",
    );
    expect((await webKit.tryDecrypt(ringStr, webKeyA)).error?.message).toBe(
      "web decrypt: Versioned ciphertext requires a keyring",
    );
    expect(nodeKit.tryDecryptBytes(ringBin, nodeKeyA).error?.message).toBe(
      "node decryptBytes: Versioned ciphertext requires a keyring",
    );
    expect((await webKit.tryDecryptBytes(ringBin, webKeyA)).error?.message).toBe(
      "web decryptBytes: Versioned ciphertext requires a keyring",
    );

    // Unsupported version
    const v2Str = ringStr.replace(/^v1\./, "v2.");
    expect(matchKeyringEncryptedPattern(v2Str)).toBe(false);
    expect(getKeyId(v2Str)).toBeNull();
    expect(nodeKit.tryDecrypt(v2Str, nodeRing).success).toBe(false);

    const v2Bin = new Uint8Array(ringBin);
    v2Bin[0] = 2;
    expect(getKeyId(v2Bin)).toBeNull();
    expect(nodeKit.tryDecryptBytes(v2Bin, nodeRing).success).toBe(false);

    // Cross-platform keyring rejected
    expect(nodeKit.tryEncrypt(data, webRing as unknown as NodeKeyring).success).toBe(false);
    expect((await webKit.tryEncrypt(data, nodeRing as unknown as WebKeyring)).success).toBe(false);
  });

  test("rejects cross-protocol splicing between string and binary keyring envelopes", async () => {
    const [webKeyA] = await webKeysPromise;
    const nodeRing = nodeKit.createKeyring({ active: "k1", keys: { k1: nodeKeyA } });
    const webRing = webKit.createKeyring({ active: "k1", keys: { k1: webKeyA } });

    const strEnc = nodeKit.encrypt("hello", nodeRing);
    const [, kid = "", ivStr = "", ctStr = "", tagStr = ""] = strEnc.split(".");
    const kidBytes = new TextEncoder().encode(kid);
    const iv = webKit.convertStrToBytes(ivStr, "base64url");
    const ct = webKit.convertStrToBytes(ctStr, "base64url");
    const tag = webKit.convertStrToBytes(tagStr, "base64url");

    // Re-pack string ciphertext's exact IV, CT, and TAG into a binary keyring envelope
    const spliced = new Uint8Array(2 + kidBytes.byteLength + iv.byteLength + ct.byteLength + tag.byteLength);
    spliced[0] = 1;
    spliced[1] = kidBytes.byteLength;
    spliced.set(kidBytes, 2);
    spliced.set(iv, 2 + kidBytes.byteLength);
    spliced.set(ct, 2 + kidBytes.byteLength + iv.byteLength);
    spliced.set(tag, 2 + kidBytes.byteLength + iv.byteLength + ct.byteLength);

    expect(nodeKit.tryDecryptBytes(spliced, nodeRing).success).toBe(false);
    expect((await webKit.tryDecryptBytes(spliced, webRing)).success).toBe(false);
  });

  test("KEYRING_ENCRYPTED_REGEX rejects banned prototype key IDs and getKeyId handles SharedArrayBuffer views", () => {
    for (const banned of ["__proto__", "constructor", "prototype"]) {
      const sample = `v1.${banned}.abc.def.ghi.`;
      expect(KEYRING_ENCRYPTED_REGEX.test(sample)).toBe(false);
      expect(matchKeyringEncryptedPattern(sample)).toBe(false);
      expect(getKeyId(sample)).toBeNull();
    }
    expect(KEYRING_ENCRYPTED_REGEX.test("v1.__proto__2.abc.def.ghi.")).toBe(true);

    const nodeRing = nodeKit.createKeyring({ active: "sab-k1", keys: { "sab-k1": nodeKeyA } });
    const bin = nodeKit.encryptBytes(binaryPayload, nodeRing);
    const sab = new SharedArrayBuffer(bin.byteLength);
    const sabView = new Uint8Array(sab);
    sabView.set(bin);
    expect(getKeyId(sabView)).toBe("sab-k1");
  });
});
