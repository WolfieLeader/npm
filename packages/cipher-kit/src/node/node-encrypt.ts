import { Buffer } from "node:buffer";
import nodeCrypto from "node:crypto";

import {
  $err,
  $fmtError,
  $fmtResultErr,
  $isPlainObj,
  $isWellFormedStr,
  $ok,
  $parseToObj,
  $stringifyObj,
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

import { $convertBytesToStr, $convertStrToBytes } from "./node-encode.js";
import { $isNodeKeyring } from "./node-keyring.js";
import type { NodeKeyring } from "./node-keyring.js";
import { $isNodeSecretKey } from "./node-secret-key.js";
import type { NodeSecretKey } from "./node-secret-key.js";

const INVALID_KEY =
  "Expected a NodeSecretKey from nodeKit.createSecretKey() or a NodeKeyring from nodeKit.createKeyring()";

interface EncryptTarget {
  readonly key: NodeSecretKey;
  readonly kid: string | null;
}

function $resolveEncryptTarget(secretKey: NodeSecretKey | NodeKeyring): Result<EncryptTarget> {
  const single = $isNodeSecretKey(secretKey);
  if (single !== null) return $ok({ key: single, kid: null });
  const ring = $isNodeKeyring(secretKey);
  if (ring !== null) {
    const activeKey = ring.keys[ring.active];
    if (activeKey !== undefined) return $ok({ key: activeKey, kid: ring.active });
  }
  return $err({ message: "node encrypt: Invalid secret key", description: INVALID_KEY });
}

function $cipherString(
  plaintext: Buffer,
  target: EncryptTarget,
  outputEncoding: CipherEncoding,
  aad: Uint8Array<ArrayBuffer> | undefined,
): Result<string> {
  const effectiveAad =
    target.kid === null ? aad : $buildEnvelopeAad(ENVELOPE_DOMAIN.strKeyring, target.kid, target.key.algorithm, aad);

  try {
    const iv = nodeCrypto.randomBytes(GCM_IV_LENGTH);
    const cipher = nodeCrypto.createCipheriv(target.key.injected.node, target.key.key, iv);
    if (effectiveAad) cipher.setAAD(effectiveAad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const body = `${iv.toString(outputEncoding)}.${encrypted.toString(outputEncoding)}.${tag.toString(outputEncoding)}.`;
    return $ok(target.kid === null ? body : `${STRING_ENVELOPE_VERSION}.${target.kid}.${body}`);
  } catch (error) {
    return $err({ message: "node encrypt: Failed to encrypt data", description: $fmtError(error) });
  } finally {
    plaintext.fill(0);
  }
}

export function $encrypt(
  data: string,
  secretKey: NodeSecretKey | NodeKeyring,
  options: EncryptOptions,
): Result<string> {
  // Any well-formed, non-empty string: whitespace is allowed. "" is rejected because its empty
  // ciphertext segment would not match the "iv.cipher.tag." format.
  if (!$isWellFormedStr(data, 1)) {
    return $err({
      message: "node encrypt: Data must be a non-empty string",
      description: "Received an empty string, a non-string value, or a string with lone UTF-16 surrogates",
    });
  }
  if (!$isPlainObj<EncryptOptions>(options)) {
    return $err({
      message: "node encrypt: Options must be a plain object",
      description: 'Pass an object like { outputEncoding: "base64url" }',
    });
  }
  const outputEncoding = options.outputEncoding ?? "base64url";
  if (!$isCipherEncoding(outputEncoding)) return $cipherEncodingErr("node encrypt", "output");
  const { aad, error: aadError } = $resolveAdditionalData(options.additionalData, "node encrypt");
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

interface DecodedParts {
  iv: Buffer;
  cipher: Buffer;
  tag: Buffer;
}

/** Decodes the `iv`, `cipher`, and `tag` segments with `inputEncoding`. */
function $decodeSegments(segments: RawSegments, inputEncoding: CipherEncoding): Result<{ result: DecodedParts }> {
  const ivBytes = $convertStrToBytes(segments.iv, inputEncoding);
  const cipherBytes = $convertStrToBytes(segments.cipher, inputEncoding);
  const tagBytes = $convertStrToBytes(segments.tag, inputEncoding);

  if (ivBytes.error || cipherBytes.error || tagBytes.error) {
    return $err({
      message: "node decrypt: Failed to decode input",
      description: `Conversion error: ${$fmtResultErr(ivBytes.error ?? cipherBytes.error ?? tagBytes.error)}`,
    });
  }
  return $ok({ result: { iv: ivBytes.result, cipher: cipherBytes.result, tag: tagBytes.result } });
}

function $decodeParts(segments: RawSegments, inputEncoding: CipherEncoding): Result<{ result: DecodedParts }> {
  const decoded = $decodeSegments(segments, inputEncoding);
  if (decoded.error) return $err(decoded.error);
  const parts = decoded.result;
  if (parts.iv.byteLength !== GCM_IV_LENGTH) {
    return $err({
      message: "node decrypt: Invalid IV length",
      description: `Expected ${GCM_IV_LENGTH} bytes, got ${parts.iv.byteLength}`,
    });
  }
  if (parts.tag.byteLength !== GCM_TAG_BYTES) {
    return $err({
      message: "node decrypt: Invalid auth tag length",
      description: `Expected ${GCM_TAG_BYTES} bytes, got ${parts.tag.byteLength}`,
    });
  }
  return $ok({ result: parts });
}

function $decipher(parts: DecodedParts, injectedKey: NodeSecretKey, aad: Uint8Array | undefined): Result<string> {
  let chunk: Buffer | undefined;
  let tail: Buffer | undefined;
  let decrypted: Buffer | undefined;
  try {
    const decipher = nodeCrypto.createDecipheriv(injectedKey.injected.node, injectedKey.key, parts.iv);
    decipher.setAuthTag(parts.tag);
    if (aad) decipher.setAAD(aad);
    chunk = decipher.update(parts.cipher);
    tail = decipher.final();
    decrypted = Buffer.concat([chunk, tail]);
  } catch (error) {
    return $err({ message: "node decrypt: Failed to decrypt data", description: $fmtError(error) });
  } finally {
    chunk?.fill(0);
    tail?.fill(0);
  }
  try {
    // Strict UTF-8: invalid bytes fail instead of becoming U+FFFD, matching Web.
    return $convertBytesToStr(decrypted, "utf8");
  } finally {
    decrypted.fill(0);
  }
}

interface ResolvedDecrypt {
  readonly key: NodeSecretKey;
  readonly segments: RawSegments;
  readonly aad: Uint8Array<ArrayBuffer> | undefined;
}

function $resolveDecryptInput(
  encrypted: string,
  parsedKeyring: ParsedKeyringString | null,
  secretKey: NodeSecretKey | NodeKeyring,
  aad: Uint8Array<ArrayBuffer> | undefined,
): Result<ResolvedDecrypt> {
  const single = $isNodeSecretKey(secretKey);
  if (single !== null) {
    if (parsedKeyring !== null) {
      return $err({
        message: "node decrypt: Versioned ciphertext requires a keyring",
        description: "Pass a keyring instead of a single secret key to decrypt data with a key ID",
      });
    }
    const [iv = "", cipher = "", tag = ""] = encrypted.split(".", 4);
    return $ok({ key: single, segments: { iv, cipher, tag }, aad });
  }
  const ring = $isNodeKeyring(secretKey);
  if (ring === null) return $err({ message: "node decrypt: Invalid secret key", description: INVALID_KEY });
  if (parsedKeyring === null) {
    return $err({
      message: "node decrypt: Keyring requires a versioned ciphertext",
      description: 'Encrypted data must be in the format "v1.kid.iv.cipher.tag."',
    });
  }
  const found = Object.hasOwn(ring.keys, parsedKeyring.kid) ? ring.keys[parsedKeyring.kid] : undefined;
  if (found === undefined) {
    return $err({
      message: "node decrypt: Unknown key ID",
      description: "The ciphertext key ID was not found in the keyring",
    });
  }
  const envelopeAad = $buildEnvelopeAad(ENVELOPE_DOMAIN.strKeyring, parsedKeyring.kid, found.algorithm, aad);
  return $ok({ key: found, segments: parsedKeyring, aad: envelopeAad });
}

export function $decrypt(
  encrypted: string,
  secretKey: NodeSecretKey | NodeKeyring,
  options: DecryptOptions,
): Result<string> {
  const isLegacy = matchEncryptedPattern(encrypted);
  const parsedKeyring = isLegacy ? null : $parseKeyringStringEnvelope(encrypted);
  if (!isLegacy && parsedKeyring === null) {
    return $err({
      message: "node decrypt: Invalid encrypted data format",
      description: 'Encrypted data must be in the format "iv.cipher.tag."',
    });
  }
  if (!$isPlainObj<DecryptOptions>(options)) {
    return $err({
      message: "node decrypt: Options must be a plain object",
      description: 'Pass an object like { inputEncoding: "base64url" }',
    });
  }
  const inputEncoding = options.inputEncoding ?? "base64url";
  if (!$isCipherEncoding(inputEncoding)) return $cipherEncodingErr("node decrypt", "input");
  const { aad, error: aadError } = $resolveAdditionalData(options.additionalData, "node decrypt");
  if (aadError) return $err(aadError);

  const resolved = $resolveDecryptInput(encrypted, parsedKeyring, secretKey, aad);
  if (resolved.error) return $err(resolved.error);

  const parts = $decodeParts(resolved.segments, inputEncoding);
  if (parts.error) return $err(parts.error);
  return $decipher(parts.result, resolved.key, resolved.aad);
}

export function $encryptObj<T extends object = Record<string, unknown>>(
  data: T,
  secretKey: NodeSecretKey | NodeKeyring,
  options: EncryptOptions,
): Result<string> {
  const { result, error } = $stringifyObj(data);
  if (error) return $err(error);
  return $encrypt(result, secretKey, options);
}

export function $decryptObj<T extends object = Record<string, unknown>>(
  encrypted: string,
  secretKey: NodeSecretKey | NodeKeyring,
  options: DecryptOptions,
): Result<{ result: T }> {
  const { result, error } = $decrypt(encrypted, secretKey, options);
  if (error) return $err(error);
  return $parseToObj<T>(result);
}
