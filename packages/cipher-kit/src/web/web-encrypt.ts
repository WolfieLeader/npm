import {
  $err,
  $fmtError,
  $fmtResultErr,
  $isPlainObj,
  $isWellFormedStr,
  $ok,
  $parseToObj,
  $stringifyObj,
  bytesToStr,
} from "@internal/helpers";
import type { Result } from "@internal/helpers";

import { GCM_IV_LENGTH, GCM_TAG_BYTES, STRING_ENVELOPE_VERSION } from "~/helpers/consts.js";
import { $buildEnvelopeAad, $parseKeyringStringEnvelope, ENVELOPE_DOMAIN } from "~/helpers/envelope.js";
import type { ParsedKeyringString } from "~/helpers/envelope.js";
import type { CipherEncoding, DecryptOptions, EncryptOptions } from "~/helpers/types.js";
import {
  $cipherEncodingErr,
  $isCipherEncoding,
  $resolveAdditionalData,
  matchEncryptedPattern,
} from "~/helpers/validate.js";

import { $convertBytesToStr, $convertStrToBytes } from "./web-encode.js";
import { $isWebKeyring } from "./web-keyring.js";
import type { WebKeyring } from "./web-keyring.js";
import { $isWebSecretKey } from "./web-secret-key.js";
import type { WebSecretKey } from "./web-secret-key.js";

const INVALID_KEY = "Expected a WebSecretKey from webKit.createSecretKey() or a WebKeyring from webKit.createKeyring()";

/** AES-GCM parameters, with `additionalData` only when there is some. */
function $gcmParams(
  injectedKey: WebSecretKey,
  iv: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer> | undefined,
): { name: "AES-GCM"; iv: Uint8Array<ArrayBuffer>; additionalData?: Uint8Array<ArrayBuffer> } {
  const name = injectedKey.injected.web;
  return aad ? { name, iv, additionalData: aad } : { name, iv };
}

interface EncryptTarget {
  readonly key: WebSecretKey;
  readonly kid: string | null;
}

function $resolveEncryptTarget(secretKey: WebSecretKey | WebKeyring): Result<EncryptTarget> {
  const single = $isWebSecretKey(secretKey);
  if (single !== null) return $ok({ key: single, kid: null });
  const ring = $isWebKeyring(secretKey);
  if (ring !== null) {
    const activeKey = ring.keys[ring.active];
    if (activeKey !== undefined) return $ok({ key: activeKey, kid: ring.active });
  }
  return $err({ message: "web encrypt: Invalid secret key", description: INVALID_KEY });
}

async function $cipherString(
  plaintext: Uint8Array<ArrayBuffer>,
  target: EncryptTarget,
  outputEncoding: CipherEncoding,
  aad: Uint8Array<ArrayBuffer> | undefined,
): Promise<Result<string>> {
  const effectiveAad =
    target.kid === null ? aad : $buildEnvelopeAad(ENVELOPE_DOMAIN.strKeyring, target.kid, target.key.algorithm, aad);

  try {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(GCM_IV_LENGTH));
    const cipherWithTag = await globalThis.crypto.subtle.encrypt(
      $gcmParams(target.key, iv, effectiveAad),
      target.key.key,
      plaintext,
    );

    const cipherOnly = cipherWithTag.slice(0, cipherWithTag.byteLength - GCM_TAG_BYTES);
    const tag = cipherWithTag.slice(cipherWithTag.byteLength - GCM_TAG_BYTES);

    // outputEncoding is validated above, so these encoders cannot fail.
    const encode = bytesToStr[outputEncoding];
    const body = `${encode(iv)}.${encode(new Uint8Array(cipherOnly))}.${encode(new Uint8Array(tag))}.`;
    return $ok(target.kid === null ? body : `${STRING_ENVELOPE_VERSION}.${target.kid}.${body}`);
  } catch (error) {
    return $err({ message: "web encrypt: Failed to encrypt data", description: $fmtError(error) });
  } finally {
    plaintext.fill(0);
  }
}

export async function $encrypt(
  data: string,
  secretKey: WebSecretKey | WebKeyring,
  options: EncryptOptions,
): Promise<Result<string>> {
  // Any well-formed, non-empty string: whitespace is allowed. "" is rejected because its empty
  // ciphertext segment would not match the "iv.cipher.tag." format.
  if (!$isWellFormedStr(data, 1)) {
    return $err({
      message: "web encrypt: Data must be a non-empty string",
      description: "Received an empty string, a non-string value, or a string with lone UTF-16 surrogates",
    });
  }

  if (!$isPlainObj<EncryptOptions>(options)) {
    return $err({
      message: "web encrypt: Options must be a plain object",
      description: 'Pass an object like { outputEncoding: "base64url" }',
    });
  }

  const outputEncoding = options.outputEncoding ?? "base64url";
  if (!$isCipherEncoding(outputEncoding)) return $cipherEncodingErr("web encrypt", "output");
  const { aad, error: aadError } = $resolveAdditionalData(options.additionalData, "web encrypt");
  if (aadError) return $err(aadError);

  const target = $resolveEncryptTarget(secretKey);
  if (target.error) return $err(target.error);

  const { result, error: encodeError } = $convertStrToBytes(data, "utf8");
  if (encodeError) return $err(encodeError);

  return $cipherString(result, target, outputEncoding, aad);
}

interface RawSegments {
  readonly iv: string;
  readonly cipher: string;
  readonly tag: string;
}

interface ResolvedDecrypt {
  readonly key: WebSecretKey;
  readonly segments: RawSegments;
  readonly aad: Uint8Array<ArrayBuffer> | undefined;
}

function $resolveDecryptInput(
  encrypted: string,
  parsedKeyring: ParsedKeyringString | null,
  secretKey: WebSecretKey | WebKeyring,
  aad: Uint8Array<ArrayBuffer> | undefined,
): Result<ResolvedDecrypt> {
  const single = $isWebSecretKey(secretKey);
  if (single !== null) {
    if (parsedKeyring !== null) {
      return $err({
        message: "web decrypt: Versioned ciphertext requires a keyring",
        description: "Pass a keyring instead of a single secret key to decrypt data with a key ID",
      });
    }
    const [iv = "", cipher = "", tag = ""] = encrypted.split(".", 4);
    return $ok({ key: single, segments: { iv, cipher, tag }, aad });
  }
  const ring = $isWebKeyring(secretKey);
  if (ring === null) return $err({ message: "web decrypt: Invalid secret key", description: INVALID_KEY });
  if (parsedKeyring === null) {
    return $err({
      message: "web decrypt: Keyring requires a versioned ciphertext",
      description: 'Encrypted data must be in the format "v1.kid.iv.cipher.tag."',
    });
  }
  const found = Object.hasOwn(ring.keys, parsedKeyring.kid) ? ring.keys[parsedKeyring.kid] : undefined;
  if (found === undefined) {
    return $err({
      message: "web decrypt: Unknown key ID",
      description: "The ciphertext key ID was not found in the keyring",
    });
  }
  const envelopeAad = $buildEnvelopeAad(ENVELOPE_DOMAIN.strKeyring, parsedKeyring.kid, found.algorithm, aad);
  return $ok({ key: found, segments: parsedKeyring, aad: envelopeAad });
}

export async function $decrypt(
  encrypted: string,
  secretKey: WebSecretKey | WebKeyring,
  options: DecryptOptions,
): Promise<Result<string>> {
  const isLegacy = matchEncryptedPattern(encrypted);
  const parsedKeyring = isLegacy ? null : $parseKeyringStringEnvelope(encrypted);
  if (!isLegacy && parsedKeyring === null) {
    return $err({
      message: "web decrypt: Invalid encrypted data format",
      description: 'Encrypted data must be in the format "iv.cipher.tag."',
    });
  }

  if (!$isPlainObj<DecryptOptions>(options)) {
    return $err({
      message: "web decrypt: Options must be a plain object",
      description: 'Pass an object like { inputEncoding: "base64url" }',
    });
  }

  const inputEncoding = options.inputEncoding ?? "base64url";
  if (!$isCipherEncoding(inputEncoding)) return $cipherEncodingErr("web decrypt", "input");
  const { aad, error: aadError } = $resolveAdditionalData(options.additionalData, "web decrypt");
  if (aadError) return $err(aadError);

  const resolved = $resolveDecryptInput(encrypted, parsedKeyring, secretKey, aad);
  if (resolved.error) return $err(resolved.error);

  const parts = $decodeParts(resolved.segments, inputEncoding);
  if (parts.error) return $err(parts.error);
  return $decipher(parts.result, resolved.key, resolved.aad);
}

interface DecodedParts {
  iv: Uint8Array<ArrayBuffer>;
  cipherWithTag: Uint8Array<ArrayBuffer>;
}

interface DecodedSegments {
  iv: Uint8Array<ArrayBuffer>;
  cipher: Uint8Array<ArrayBuffer>;
  tag: Uint8Array<ArrayBuffer>;
}

/** Decodes the `iv`, `cipher`, and `tag` segments with `inputEncoding`. */
function $decodeSegments(segments: RawSegments, inputEncoding: CipherEncoding): Result<{ result: DecodedSegments }> {
  const ivBytes = $convertStrToBytes(segments.iv, inputEncoding);
  const cipherBytes = $convertStrToBytes(segments.cipher, inputEncoding);
  const tagBytes = $convertStrToBytes(segments.tag, inputEncoding);

  if (ivBytes.error || cipherBytes.error || tagBytes.error) {
    return $err({
      message: "web decrypt: Failed to decode input",
      description: `Conversion error: ${$fmtResultErr(ivBytes.error ?? cipherBytes.error ?? tagBytes.error)}`,
    });
  }
  return $ok({ result: { iv: ivBytes.result, cipher: cipherBytes.result, tag: tagBytes.result } });
}

function $decodeParts(segments: RawSegments, inputEncoding: CipherEncoding): Result<{ result: DecodedParts }> {
  const decoded = $decodeSegments(segments, inputEncoding);
  if (decoded.error) return $err(decoded.error);
  const { iv: ivB, cipher: cipherB, tag: tagB } = decoded.result;
  if (ivB.byteLength !== GCM_IV_LENGTH) {
    return $err({
      message: "web decrypt: Invalid IV length",
      description: `Expected ${GCM_IV_LENGTH} bytes, got ${ivB.byteLength}`,
    });
  }
  if (tagB.byteLength !== GCM_TAG_BYTES) {
    return $err({
      message: "web decrypt: Invalid auth tag length",
      description: `Expected ${GCM_TAG_BYTES} bytes, got ${tagB.byteLength}`,
    });
  }

  const cipherWithTag = new Uint8Array(cipherB.byteLength + tagB.byteLength);
  cipherWithTag.set(cipherB, 0);
  cipherWithTag.set(tagB, cipherB.byteLength);
  return $ok({ result: { iv: ivB, cipherWithTag } });
}

async function $decipher(
  parts: DecodedParts,
  injectedKey: WebSecretKey,
  aad: Uint8Array<ArrayBuffer> | undefined,
): Promise<Result<string>> {
  let decrypted: Uint8Array | undefined;
  try {
    decrypted = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        $gcmParams(injectedKey, parts.iv, aad),
        injectedKey.key,
        parts.cipherWithTag,
      ),
    );
    return $convertBytesToStr(decrypted, "utf8");
  } catch (error) {
    return $err({ message: "web decrypt: Failed to decrypt data", description: $fmtError(error) });
  } finally {
    decrypted?.fill(0);
  }
}

export async function $encryptObj<T extends object = Record<string, unknown>>(
  data: T,
  secretKey: WebSecretKey | WebKeyring,
  options: EncryptOptions,
): Promise<Result<string>> {
  const { result, error } = $stringifyObj(data);
  if (error) return $err(error);
  return $encrypt(result, secretKey, options);
}

export async function $decryptObj<T extends object = Record<string, unknown>>(
  encrypted: string,
  secretKey: WebSecretKey | WebKeyring,
  options: DecryptOptions,
): Promise<Result<{ result: T }>> {
  const { result, error } = await $decrypt(encrypted, secretKey, options);
  if (error) return $err(error);
  return $parseToObj<T>(result);
}
