import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { getKeyId, nodeKit, tryParseToObj, tryStringifyObj, webKit } from "~/export.js";

import { anyText, failure, runtimeFailure, secret } from "./__helpers__.js";

const anyValue = fc.anything({
  withNullPrototype: true,
  withBigInt: true,
  withMap: true,
  withSet: true,
  withDate: true,
});
const SENTINEL = "SENTINEL-7f3a";
const hostile = fc.oneof(
  anyValue,
  fc.constant(SENTINEL),
  fc.constant(`${SENTINEL}\uD800`),
  fc.constant([SENTINEL]),
  fc.constant(Object.create(null) as unknown),
);
const optionKeys = fc.constantFrom(
  "additionalData",
  "algorithm",
  "digest",
  "salt",
  "info",
  "inputEncoding",
  "outputEncoding",
  "iterations",
  "keyLength",
  "saltLength",
  "length",
  "version",
);

// Additional data as a caller passes it: omitted, a string or bytes, half of them known edge cases.
type Aad = string | Uint8Array | undefined;
const edgeAad = fc.constantFrom<Aad>(
  undefined,
  "",
  new Uint8Array(0),
  "\u0000",
  new Uint8Array([0]),
  ".",
  "user:1",
  "ｕｓｅｒ:1",
  "\u{10FFFF}",
  new Uint8Array([0xff, 0xfe]),
);
const anyAad = fc.oneof(edgeAad, anyText, fc.uint8Array({ maxLength: 64 }));
/** Two AAD values, often the same bytes in another form, so equal and different pairs both come up. */
const aadPair = fc.oneof(
  fc.tuple(anyAad, anyAad),
  anyAad.map((a): [Aad, Aad] => [a, a]),
  anyText.map((t): [Aad, Aad] => [t, new TextEncoder().encode(t)]),
  fc.constantFrom<[Aad, Aad]>(
    ["ｕｓｅｒ:1", "user:1"],
    ["ｕｓｅｒ:1", new TextEncoder().encode("ｕｓｅｒ:1")],
    ["", undefined],
  ),
);

function $aadBytes(a: Aad): Uint8Array {
  return typeof a === "string" ? new TextEncoder().encode(a) : (a ?? new Uint8Array(0));
}

function $sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
}

function $withAad(a: Aad): { additionalData?: string | Uint8Array } {
  return a === undefined ? {} : { additionalData: a };
}

type AnyFn = (...args: never[]) => unknown;
const call = (fn: AnyFn, ...args: unknown[]): unknown => (fn as (...a: unknown[]) => unknown)(...args);

/** The fields a safety check reads from any Result. */
function $resultShape(result: unknown): { success: unknown; error: string } {
  const { success, error } = result as { success: unknown; error?: unknown };
  return { success: typeof success, error: JSON.stringify(error ?? null) };
}

const KEY_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_:-";
const keyIdChar = fc.integer({ min: 0, max: KEY_ID_ALPHABET.length - 1 }).map((i) => KEY_ID_ALPHABET.charAt(i));
const validKeyId = fc
  .string({ unit: keyIdChar, minLength: 1, maxLength: 32 })
  .filter((id) => id !== "__proto__" && id !== "constructor" && id !== "prototype");
const distinctKeyIds = fc.tuple(validKeyId, validKeyId).filter(([a, b]) => a !== b);

describe("cipher-kit properties", () => {
  const nodeKey = nodeKit.createSecretKey(secret);
  const nodeKey2 = nodeKit.createSecretKey(`${secret}-rotated`);
  const webKey = webKit.createSecretKey(secret);
  const webKey2 = webKit.createSecretKey(`${secret}-rotated`);

  test("any non-empty string round-trips between every pair of Node and Web", async () => {
    const web = await webKey;
    await fc.assert(
      fc.asyncProperty(
        anyText.filter((t) => t !== ""),
        async (text) => {
          const fromNode = nodeKit.encrypt(text, nodeKey);
          const fromWeb = await webKit.encrypt(text, web);
          expect(nodeKit.decrypt(fromNode, nodeKey)).toBe(text);
          expect(nodeKit.decrypt(fromWeb, nodeKey)).toBe(text);
          expect(await webKit.decrypt(fromNode, web)).toBe(text);
          expect(await webKit.decrypt(fromWeb, web)).toBe(text);
          expect(nodeKit.hash(text)).toBe(await webKit.hash(text));
        },
      ),
    );
  });

  test("decrypt with additional data returns the data when its bytes equal encrypt's, and fails otherwise", async () => {
    const web = await webKey;
    const nodeAuthFailure = failure(
      "node decrypt: Failed to decrypt data",
      "Unsupported state or unable to authenticate data",
    );
    const webAuthFailure = runtimeFailure("web decrypt: Failed to decrypt data");
    await fc.assert(
      fc.asyncProperty(
        anyText.filter((t) => t !== ""),
        aadPair,
        async (text, [encryptAad, decryptAad]) => {
          const same = $sameBytes($aadBytes(encryptAad), $aadBytes(decryptAad));
          const nodeExpected = same ? { success: true, result: text } : nodeAuthFailure;
          const webExpected = same ? { success: true, result: text } : webAuthFailure;
          for (const encrypted of [
            nodeKit.encrypt(text, nodeKey, $withAad(encryptAad)),
            await webKit.encrypt(text, web, $withAad(encryptAad)),
          ]) {
            expect(nodeKit.tryDecrypt(encrypted, nodeKey, $withAad(decryptAad))).toStrictEqual(nodeExpected);
            expect(await webKit.tryDecrypt(encrypted, web, $withAad(decryptAad))).toStrictEqual(webExpected);
          }
        },
      ),
    );
  });

  test("binary AEAD round-trips any Uint8Array between Node and Web and rejects mismatched AAD", async () => {
    const web = await webKey;
    const nodeAuthFailure = failure(
      "node decryptBytes: Failed to decrypt data",
      "Unsupported state or unable to authenticate data",
    );
    const webAuthFailure = runtimeFailure("web decryptBytes: Failed to decrypt data");
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 256 }), aadPair, async (bytes, [encryptAad, decryptAad]) => {
        const same = $sameBytes($aadBytes(encryptAad), $aadBytes(decryptAad));
        const nodeExpected = same ? { success: true, result: bytes } : nodeAuthFailure;
        const webExpected = same ? { success: true, result: bytes } : webAuthFailure;
        for (const encrypted of [
          nodeKit.encryptBytes(bytes, nodeKey, $withAad(encryptAad)),
          await webKit.encryptBytes(bytes, web, $withAad(encryptAad)),
        ]) {
          expect(nodeKit.tryDecryptBytes(encrypted, nodeKey, $withAad(decryptAad))).toStrictEqual(nodeExpected);
          expect(await webKit.tryDecryptBytes(encrypted, web, $withAad(decryptAad))).toStrictEqual(webExpected);
        }
      }),
    );
  });

  test("keyring rotation round-trips strings and bytes across Node and Web and rejects swapped key IDs", async () => {
    const web1 = await webKey;
    const web2 = await webKey2;
    await fc.assert(
      fc.asyncProperty(
        distinctKeyIds,
        anyText.filter((t) => t !== ""),
        fc.uint8Array({ maxLength: 128 }),
        anyAad,
        async ([kidA, kidB], text, bytes, aad) => {
          const opts = $withAad(aad);
          const nRingA = nodeKit.createKeyring({ active: kidA, keys: { [kidA]: nodeKey } });
          const nRingAB = nodeKit.createKeyring({ active: kidB, keys: { [kidA]: nodeKey, [kidB]: nodeKey2 } });
          const wRingA = webKit.createKeyring({ active: kidA, keys: { [kidA]: web1 } });
          const wRingAB = webKit.createKeyring({ active: kidB, keys: { [kidA]: web1, [kidB]: web2 } });

          const strA = nodeKit.encrypt(text, nRingA, opts);
          const strB = await webKit.encrypt(text, wRingAB, opts);
          expect(getKeyId(strA)).toBe(kidA);
          expect(getKeyId(strB)).toBe(kidB);
          expect(await webKit.decrypt(strA, wRingAB, opts)).toBe(text);
          expect(nodeKit.decrypt(strB, nRingAB, opts)).toBe(text);

          const binA = await webKit.encryptBytes(bytes, wRingA, opts);
          const binB = nodeKit.encryptBytes(bytes, nRingAB, opts);
          expect(getKeyId(binA)).toBe(kidA);
          expect(getKeyId(binB)).toBe(kidB);
          expect(nodeKit.decryptBytes(binA, nRingAB, opts)).toStrictEqual(bytes);
          expect(await webKit.decryptBytes(binB, wRingAB, opts)).toStrictEqual(bytes);

          // Swapping kidA -> kidB in a keyring where both point to identical key material must fail auth.
          const sameKeyRing = nodeKit.createKeyring({ active: kidA, keys: { [kidA]: nodeKey, [kidB]: nodeKey } });
          const swappedStr = `v1.${kidB}.${strA.slice(3 + kidA.length + 1)}`;
          expect(nodeKit.tryDecrypt(swappedStr, sameKeyRing, opts).success).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  test("hostile arguments to every Node try* function return a Result that never echoes them", () => {
    const nodeRing = nodeKit.createKeyring({ active: "k1", keys: { k1: nodeKey } });
    fc.assert(
      fc.property(hostile, hostile, optionKeys, hostile, (a, b, key, value) => {
        // A fast KDF keeps the password functions quick when the hostile value happens to be valid.
        const options = { iterations: 100_000, keyLength: 16, [key]: value };
        for (const result of [
          call(nodeKit.tryCreateSecretKey, a, options),
          call(nodeKit.tryCreateKeyring, a),
          call(nodeKit.tryCreateKeyring, { active: a, keys: b }),
          call(nodeKit.tryEncrypt, a, nodeKey, options),
          call(nodeKit.tryEncrypt, a, nodeRing, options),
          call(nodeKit.tryEncrypt, SENTINEL, b, options),
          call(nodeKit.tryDecrypt, a, nodeKey, options),
          call(nodeKit.tryDecrypt, a, nodeRing, options),
          call(nodeKit.tryEncryptBytes, a, nodeKey, options),
          call(nodeKit.tryEncryptBytes, a, nodeRing, options),
          call(nodeKit.tryDecryptBytes, a, nodeKey, options),
          call(nodeKit.tryDecryptBytes, a, nodeRing, options),
          call(nodeKit.tryEncryptObj, a, nodeKey, options),
          call(nodeKit.tryDecryptObj, a, nodeKey, options),
          call(nodeKit.tryHash, a, options),
          call(nodeKit.tryHashPassword, a, options),
          call(nodeKit.tryVerifyPassword, a, b, SENTINEL, options),
          call(nodeKit.tryHmac, a, SENTINEL, options),
          call(nodeKit.tryHmac, SENTINEL, b, options),
          call(nodeKit.tryVerifyHmac, a, b, SENTINEL, options),
          call(nodeKit.tryVerifyHmac, SENTINEL, a, b, options),
          call(nodeKit.tryRandomToken, a, value),
          call(nodeKit.tryRandomCode, a),
          call(nodeKit.tryGenerateUuid, a),
          call(nodeKit.tryGenerateUuid, options),
          call(nodeKit.tryConvertStrToBytes, a, value),
          call(nodeKit.tryConvertBytesToStr, a, value),
          call(nodeKit.tryConvertEncoding, a, value, b),
          call(tryStringifyObj, a),
          call(tryParseToObj, a),
        ]) {
          const { success, error } = $resultShape(result);
          expect(success).toBe("boolean");
          expect(error).not.toContain(SENTINEL);
        }
      }),
      { numRuns: 300 },
    );
  });

  test("hostile arguments to the Web try* functions resolve to a Result that never echoes them", async () => {
    const web = await webKey;
    const webRing = webKit.createKeyring({ active: "k1", keys: { k1: web } });
    await fc.assert(
      fc.asyncProperty(hostile, hostile, optionKeys, hostile, async (a, b, key, value) => {
        const options = { [key]: value };
        for (const result of await Promise.all([
          call(webKit.tryCreateSecretKey, a, options),
          call(webKit.tryCreateKeyring, a),
          call(webKit.tryCreateKeyring, { active: a, keys: b }),
          call(webKit.tryEncrypt, a, web, options),
          call(webKit.tryEncrypt, a, webRing, options),
          call(webKit.tryEncrypt, SENTINEL, b, options),
          call(webKit.tryDecrypt, a, web, options),
          call(webKit.tryDecrypt, a, webRing, options),
          call(webKit.tryEncryptBytes, a, web, options),
          call(webKit.tryEncryptBytes, a, webRing, options),
          call(webKit.tryDecryptBytes, a, web, options),
          call(webKit.tryDecryptBytes, a, webRing, options),
          call(webKit.tryEncryptObj, a, web, options),
          call(webKit.tryDecryptObj, a, web, options),
          call(webKit.tryHash, a, options),
          call(webKit.tryHmac, a, SENTINEL, options),
          call(webKit.tryHmac, SENTINEL, b, options),
          call(webKit.tryVerifyHmac, a, b, SENTINEL, options),
          call(webKit.tryVerifyHmac, SENTINEL, a, b, options),
          call(webKit.tryRandomToken, a, value),
          call(webKit.tryRandomCode, a),
          call(webKit.tryGenerateUuid, a),
          call(webKit.tryGenerateUuid, options),
          call(webKit.tryConvertStrToBytes, a, value),
          call(webKit.tryConvertBytesToStr, a, value),
          call(webKit.tryConvertEncoding, a, value, b),
        ])) {
          const { success, error } = $resultShape(result);
          expect(success).toBe("boolean");
          expect(error).not.toContain(SENTINEL);
        }
      }),
      { numRuns: 300 },
    );
  });
});
