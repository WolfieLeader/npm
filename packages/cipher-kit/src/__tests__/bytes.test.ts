import { Buffer } from "node:buffer";

import { describe, expect, test } from "vitest";

import { getKeyId, nodeKit, webKit } from "~/export.js";
import type { DecryptBytesOptions, EncryptBytesOptions } from "~/export.js";

import { failure, lacksNodeAes192, runtimeFailure, secret } from "./__helpers__.js";

const NODE_AUTH_FAILURE = failure(
  "node decryptBytes: Failed to decrypt data",
  "Unsupported state or unable to authenticate data",
);
const WEB_AUTH_FAILURE = runtimeFailure("web decryptBytes: Failed to decrypt data");

const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
const nonUtf8 = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0xc0, 0xaf, 0xed, 0xa0, 0x80]);

const nodeKey = nodeKit.createSecretKey(secret);
const webKeyPromise = webKit.createSecretKey(secret);

/** Flips one bit at `index` in a copy of `bytes`. */
function $flipAt(bytes: Uint8Array, index: number): Uint8Array {
  const copy = new Uint8Array(bytes);
  const current = copy[index] ?? 0;
  copy[index] = current ^ 0x01;
  return copy;
}

describe("Binary AEAD (encryptBytes / decryptBytes)", () => {
  test("Node and Web round-trip empty, non-UTF-8, and all-256-byte payloads", async () => {
    const webKey = await webKeyPromise;
    for (const payload of [new Uint8Array(0), new Uint8Array([42]), nonUtf8, allBytes]) {
      const nodeEnc = nodeKit.encryptBytes(payload, nodeKey);
      expect(nodeEnc).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(nodeEnc)).toBe(false);
      expect(nodeEnc.byteLength).toBe(30 + payload.byteLength);
      expect(getKeyId(nodeEnc)).toBeNull();

      const nodeDec = nodeKit.decryptBytes(nodeEnc, nodeKey);
      expect(nodeDec).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(nodeDec)).toBe(false);
      expect(nodeDec).toStrictEqual(payload);

      const webEnc = await webKit.encryptBytes(payload, webKey);
      expect(webEnc.byteLength).toBe(30 + payload.byteLength);
      expect(getKeyId(webEnc)).toBeNull();
      expect(await webKit.decryptBytes(webEnc, webKey)).toStrictEqual(payload);

      // Cross-platform interoperability
      expect(await webKit.decryptBytes(nodeEnc, webKey)).toStrictEqual(payload);
      expect(nodeKit.decryptBytes(webEnc, nodeKey)).toStrictEqual(payload);
    }
  });

  test("distinct encryptions of identical bytes produce different ciphertexts", async () => {
    const webKey = await webKeyPromise;
    expect(nodeKit.encryptBytes(nonUtf8, nodeKey)).not.toStrictEqual(nodeKit.encryptBytes(nonUtf8, nodeKey));
    expect(await webKit.encryptBytes(nonUtf8, webKey)).not.toStrictEqual(await webKit.encryptBytes(nonUtf8, webKey));
  });

  test("subarray views and Buffers encrypt and decrypt only their own slice", async () => {
    const webKey = await webKeyPromise;
    const backing = new Uint8Array([9, 9, 1, 2, 3, 4, 9, 9]);
    const view = backing.subarray(2, 6);
    const expected = new Uint8Array([1, 2, 3, 4]);

    const fromNode = nodeKit.encryptBytes(view, nodeKey);
    expect(await webKit.decryptBytes(fromNode, webKey)).toStrictEqual(expected);

    const fromWeb = await webKit.encryptBytes(view, webKey);
    expect(nodeKit.decryptBytes(fromWeb, nodeKey)).toStrictEqual(expected);

    // Encrypted slice inside a larger buffer also decrypts cleanly
    const padded = new Uint8Array(fromNode.byteLength + 4);
    padded.set(fromNode, 2);
    const encView = padded.subarray(2, 2 + fromNode.byteLength);
    expect(nodeKit.decryptBytes(encView, nodeKey)).toStrictEqual(expected);
    expect(await webKit.decryptBytes(encView, webKey)).toStrictEqual(expected);

    const buf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const fromBuf = await webKit.encryptBytes(buf, webKey);
    expect(nodeKit.decryptBytes(fromBuf, nodeKey)).toStrictEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  test("Cross-platform: works across AES-128-GCM, AES-192-GCM, and AES-256-GCM", async () => {
    const algorithms = lacksNodeAes192
      ? (["aes128gcm", "aes256gcm"] as const)
      : (["aes128gcm", "aes192gcm", "aes256gcm"] as const);
    for (const algorithm of algorithms) {
      const nk = nodeKit.createSecretKey(secret, { algorithm });
      const wk = await webKit.createSecretKey(secret, { algorithm });
      const nEnc = nodeKit.encryptBytes(nonUtf8, nk);
      const wEnc = await webKit.encryptBytes(nonUtf8, wk);
      expect(await webKit.decryptBytes(nEnc, wk)).toStrictEqual(nonUtf8);
      expect(nodeKit.decryptBytes(wEnc, nk)).toStrictEqual(nonUtf8);
    }
  });

  test("AAD binds binary ciphertexts on both Node and Web", async () => {
    const webKey = await webKeyPromise;
    const textAad = "blob:日本:🦊";
    const bytesAad = new TextEncoder().encode(textAad);

    const nodeEnc = nodeKit.encryptBytes(nonUtf8, nodeKey, { additionalData: textAad });
    const webEnc = await webKit.encryptBytes(nonUtf8, webKey, { additionalData: bytesAad });

    // String and UTF-8 bytes are equivalent
    expect(nodeKit.decryptBytes(nodeEnc, nodeKey, { additionalData: bytesAad })).toStrictEqual(nonUtf8);
    expect(await webKit.decryptBytes(nodeEnc, webKey, { additionalData: bytesAad })).toStrictEqual(nonUtf8);
    expect(nodeKit.decryptBytes(webEnc, nodeKey, { additionalData: textAad })).toStrictEqual(nonUtf8);
    expect(await webKit.decryptBytes(webEnc, webKey, { additionalData: textAad })).toStrictEqual(nonUtf8);

    // Wrong or missing AAD fails
    for (const badOpts of [{}, { additionalData: "blob:other" }, { additionalData: new Uint8Array([1]) }]) {
      expect(nodeKit.tryDecryptBytes(nodeEnc, nodeKey, badOpts)).toStrictEqual(NODE_AUTH_FAILURE);
      expect(await webKit.tryDecryptBytes(nodeEnc, webKey, badOpts)).toStrictEqual(WEB_AUTH_FAILURE);
    }

    // Empty AAD equals omitted
    const noAad = nodeKit.encryptBytes(nonUtf8, nodeKey);
    expect(await webKit.decryptBytes(noAad, webKey, { additionalData: "" })).toStrictEqual(nonUtf8);
    expect(nodeKit.decryptBytes(noAad, nodeKey, { additionalData: new Uint8Array(0) })).toStrictEqual(nonUtf8);
  });

  test("tampering with header, IV, ciphertext, tag, or truncating fails on both kits", async () => {
    const webKey = await webKeyPromise;
    const sealed = nodeKit.encryptBytes(allBytes, nodeKey, { additionalData: "ctx" });

    // Version byte (0), kidLen byte (1)
    const badVersion = $flipAt(sealed, 0);
    expect(nodeKit.tryDecryptBytes(badVersion, nodeKey, { additionalData: "ctx" }).success).toBe(false);
    expect((await webKit.tryDecryptBytes(badVersion, webKey, { additionalData: "ctx" })).success).toBe(false);

    const badKidLen = $flipAt(sealed, 1);
    expect(nodeKit.tryDecryptBytes(badKidLen, nodeKey, { additionalData: "ctx" }).success).toBe(false);
    expect((await webKit.tryDecryptBytes(badKidLen, webKey, { additionalData: "ctx" })).success).toBe(false);

    // IV (byte 2), ciphertext (byte 20), auth tag (last byte)
    for (const idx of [2, 20, sealed.byteLength - 1]) {
      const tampered = $flipAt(sealed, idx);
      expect(nodeKit.tryDecryptBytes(tampered, nodeKey, { additionalData: "ctx" })).toStrictEqual(NODE_AUTH_FAILURE);
      expect(await webKit.tryDecryptBytes(tampered, webKey, { additionalData: "ctx" })).toStrictEqual(WEB_AUTH_FAILURE);
    }

    // Truncated below minimum or missing 1 byte, or trailing extra byte
    for (const bad of [
      sealed.subarray(0, 29),
      sealed.subarray(0, sealed.byteLength - 1),
      new Uint8Array([...sealed, 0]),
    ]) {
      expect(nodeKit.tryDecryptBytes(bad, nodeKey, { additionalData: "ctx" }).success).toBe(false);
      expect((await webKit.tryDecryptBytes(bad, webKey, { additionalData: "ctx" })).success).toBe(false);
    }
  });

  test("wrong key and wrong algorithm fail decryption", async () => {
    const otherNodeKey = nodeKit.createSecretKey(`${secret}!`);
    const otherWebKey = await webKit.createSecretKey(`${secret}!`);
    const aes128Node = nodeKit.createSecretKey(secret, { algorithm: "aes128gcm" });
    const aes128Web = await webKit.createSecretKey(secret, { algorithm: "aes128gcm" });

    const sealed = nodeKit.encryptBytes(nonUtf8, nodeKey);
    expect(nodeKit.tryDecryptBytes(sealed, otherNodeKey)).toStrictEqual(NODE_AUTH_FAILURE);
    expect(await webKit.tryDecryptBytes(sealed, otherWebKey)).toStrictEqual(WEB_AUTH_FAILURE);
    expect(nodeKit.tryDecryptBytes(sealed, aes128Node)).toStrictEqual(NODE_AUTH_FAILURE);
    expect(await webKit.tryDecryptBytes(sealed, aes128Web)).toStrictEqual(WEB_AUTH_FAILURE);
    expect(() => nodeKit.decryptBytes(sealed, otherNodeKey)).toThrow("node decryptBytes: Failed to decrypt data");
    await expect(webKit.decryptBytes(sealed, otherWebKey)).rejects.toThrow("web decryptBytes: Failed to decrypt data");
  });

  test("rejects non-Uint8Array input, detached buffers, bad options, and wrong platform keys", async () => {
    const webKey = await webKeyPromise;
    const sealed = nodeKit.encryptBytes(nonUtf8, nodeKey);

    // Non-Uint8Array data
    for (const invalid of ["hello", 123, null, undefined, new ArrayBuffer(8), new Uint16Array(2), [1, 2]]) {
      expect(nodeKit.tryEncryptBytes(invalid as unknown as Uint8Array, nodeKey).success).toBe(false);
      expect((await webKit.tryEncryptBytes(invalid as unknown as Uint8Array, webKey)).success).toBe(false);
      expect(nodeKit.tryDecryptBytes(invalid as unknown as Uint8Array, nodeKey).success).toBe(false);
      expect((await webKit.tryDecryptBytes(invalid as unknown as Uint8Array, webKey)).success).toBe(false);
    }

    // Bad options
    expect(nodeKit.tryEncryptBytes(nonUtf8, nodeKey, 42 as unknown as EncryptBytesOptions).success).toBe(false);
    expect((await webKit.tryEncryptBytes(nonUtf8, webKey, 42 as unknown as EncryptBytesOptions)).success).toBe(false);
    expect(nodeKit.tryDecryptBytes(sealed, nodeKey, 42 as unknown as DecryptBytesOptions).success).toBe(false);
    expect((await webKit.tryDecryptBytes(sealed, webKey, 42 as unknown as DecryptBytesOptions)).success).toBe(false);

    // Cross-platform key rejected
    expect(nodeKit.tryEncryptBytes(nonUtf8, webKey as unknown as typeof nodeKey).success).toBe(false);
    expect((await webKit.tryEncryptBytes(nonUtf8, nodeKey as unknown as typeof webKey)).success).toBe(false);
    expect(nodeKit.tryDecryptBytes(sealed, webKey as unknown as typeof nodeKey).success).toBe(false);
    expect((await webKit.tryDecryptBytes(sealed, nodeKey as unknown as typeof webKey)).success).toBe(false);

    // Detached buffer fails cleanly instead of throwing
    const detached = new Uint8Array([1, 2, 3]);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(nodeKit.tryEncryptBytes(detached, nodeKey).success).toBe(false);
    expect((await webKit.tryEncryptBytes(detached, webKey)).success).toBe(false);
    expect(nodeKit.tryDecryptBytes(detached, nodeKey).success).toBe(false);
    expect((await webKit.tryDecryptBytes(detached, webKey)).success).toBe(false);
    expect(getKeyId(detached)).toBeNull();
  });
});
