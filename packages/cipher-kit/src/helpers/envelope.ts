import { $err, $isPlainObj, $newStrictUtf8Decoder, $ok, textEncoder } from "@internal/helpers";
import type { Result } from "@internal/helpers";
import {
  BINARY_ENVELOPE_VERSION,
  GCM_IV_LENGTH,
  GCM_TAG_BYTES,
  MAX_KEY_ID_LENGTH,
  MAX_KEYRING_KEYS,
  MIN_BINARY_ENVELOPE_BYTES,
} from "./consts.js";
import type { EncryptionAlgorithm, KeyringInput } from "./types.js";
import { $isObj } from "./validate.js";

const BANNED_KEY_IDS = new Set(["__proto__", "constructor", "prototype"]);
const KEY_ID_REGEX = /^[A-Za-z0-9_:-]{1,64}$/;
const utf8Decoder = $newStrictUtf8Decoder();

/** Domain tags separating string keyring, binary single-key, and binary keyring AAD framing. */
export const ENVELOPE_DOMAIN = {
  strKeyring: "cipher-kit:v1:str:kid",
  binSingle: "cipher-kit:v1:bin",
  binKeyring: "cipher-kit:v1:bin:kid",
} as const;

export type EnvelopeDomain = (typeof ENVELOPE_DOMAIN)[keyof typeof ENVELOPE_DOMAIN];

/** Matches the versioned keyring string payload format `"v1.kid.iv.cipher.tag."`. */
export const KEYRING_ENCRYPTED_REGEX: RegExp =
  /^v1\.(?!__proto__\.|constructor\.|prototype\.)([A-Za-z0-9_:-]{1,64})\.([A-Za-z0-9+/_-][A-Za-z0-9+/=_-]*)\.([A-Za-z0-9+/_-][A-Za-z0-9+/=_-]*)\.([A-Za-z0-9+/_-][A-Za-z0-9+/=_-]*)\.$/;

/** Checks whether a value is a valid key ID (1–64 ASCII chars in `[A-Za-z0-9_:-]`, excluding prototype keys). */
function $isValidKeyId(x: unknown): x is string {
  return typeof x === "string" && KEY_ID_REGEX.test(x) && !BANNED_KEY_IDS.has(x);
}

/**
 * Structural check only — validates the dot-separated `"v1.kid.iv.cipher.tag."` keyring envelope format
 * but does NOT verify encoding validity or authenticate the ciphertext.
 */
export function matchKeyringEncryptedPattern(data: string): boolean {
  if (typeof data !== "string") return false;
  const match = KEYRING_ENCRYPTED_REGEX.exec(data);
  return match !== null && !BANNED_KEY_IDS.has(match[1] ?? "");
}

/** Parsed segments of a versioned keyring string envelope (`"v1.kid.iv.cipher.tag."`). */
export interface ParsedKeyringString {
  readonly kid: string;
  readonly iv: string;
  readonly cipher: string;
  readonly tag: string;
}

/** Parses `"v1.kid.iv.cipher.tag."` into its unauthenticated segments, or returns `null`. */
export function $parseKeyringStringEnvelope(encrypted: string): ParsedKeyringString | null {
  if (typeof encrypted !== "string") return null;
  const match = KEYRING_ENCRYPTED_REGEX.exec(encrypted);
  if (match === null) return null;
  const kid = match[1];
  const iv = match[2];
  const cipher = match[3];
  const tag = match[4];
  if (kid === undefined || iv === undefined || cipher === undefined || tag === undefined) return null;
  if (BANNED_KEY_IDS.has(kid)) return null;
  return { kid, iv, cipher, tag };
}

/** Reads the unauthenticated key ID from a binary envelope header, or returns `null`. */
function $readBinaryKeyId(bytes: Uint8Array): string | null {
  try {
    if (bytes.byteLength < MIN_BINARY_ENVELOPE_BYTES) return null;
    if (bytes[0] !== BINARY_ENVELOPE_VERSION) return null;
    const kidLen = bytes[1];
    if (kidLen === undefined || kidLen < 1 || kidLen > MAX_KEY_ID_LENGTH) return null;
    if (bytes.byteLength < MIN_BINARY_ENVELOPE_BYTES + kidLen) return null;
    // Copy the <= 64-byte key ID into an ArrayBuffer-backed Uint8Array so browsers accept SharedArrayBuffer views.
    const kid = utf8Decoder.decode(bytes.slice(2, 2 + kidLen));
    return $isValidKeyId(kid) ? kid : null;
  } catch (error) {
    // Detached ArrayBuffer views throw TypeError on access; treat as unreadable header.
    return error instanceof Error ? null : null;
  }
}

/**
 * Extracts the unauthenticated key ID from a versioned string (`"v1.kid.iv.cipher.tag."`) or binary envelope.
 *
 * @remarks
 * Returns `null` for legacy unversioned ciphertexts (`"iv.cipher.tag."`), single-key binary ciphertexts, or malformed
 * input. The returned key ID is **not** authenticated until verified by `decrypt` / `decryptBytes` — use it only to
 * inspect whether a ciphertext should be re-encrypted with a newer active key after decryption succeeds.
 *
 * @param encrypted - The encrypted string or `Uint8Array` to inspect.
 * @returns The key ID if present and syntactically valid, otherwise `null`.
 */
export function getKeyId(encrypted: string | Uint8Array): string | null {
  if (typeof encrypted === "string") {
    const parsed = $parseKeyringStringEnvelope(encrypted);
    return parsed === null ? null : parsed.kid;
  }
  if (encrypted instanceof Uint8Array) return $readBinaryKeyId(encrypted);
  return null;
}

/**
 * Builds canonical, length-prefixed AAD binding the envelope domain, key ID, algorithm, and optional caller AAD.
 *
 * Format: `u16be(domainLen) || domainBytes || u16be(kidLen) || kidBytes || u16be(algLen) || algBytes || u32be(userAadLen) || userAad`.
 * Every variable-length field is length-prefixed so distinct tuples can never collide.
 */
export function $buildEnvelopeAad(
  domain: EnvelopeDomain,
  kid: string,
  algorithm: EncryptionAlgorithm,
  userAad: Uint8Array<ArrayBuffer> | undefined,
): Uint8Array<ArrayBuffer> {
  const domainBytes = textEncoder.encode(domain);
  const kidBytes = textEncoder.encode(kid);
  const algBytes = textEncoder.encode(algorithm);
  const userLen = userAad === undefined ? 0 : userAad.byteLength;
  const totalLen = 2 + domainBytes.byteLength + 2 + kidBytes.byteLength + 2 + algBytes.byteLength + 4 + userLen;

  const buffer = new ArrayBuffer(totalLen);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let offset = 0;

  view.setUint16(offset, domainBytes.byteLength, false);
  offset += 2;
  out.set(domainBytes, offset);
  offset += domainBytes.byteLength;
  view.setUint16(offset, kidBytes.byteLength, false);
  offset += 2;
  out.set(kidBytes, offset);
  offset += kidBytes.byteLength;
  view.setUint16(offset, algBytes.byteLength, false);
  offset += 2;
  out.set(algBytes, offset);
  offset += algBytes.byteLength;
  view.setUint32(offset, userLen, false);
  offset += 4;
  if (userAad !== undefined) out.set(userAad, offset);

  return out;
}

/** Packs `[version=1, kidLen, ...kidBytes, ...iv, ...cipher, ...tag]` into a fresh `Uint8Array`. */
export function $packBinaryEnvelope(
  kid: string | null,
  iv: Uint8Array,
  cipher: Uint8Array,
  tag: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const kidBytes = kid === null ? undefined : textEncoder.encode(kid);
  const kidLen = kidBytes === undefined ? 0 : kidBytes.byteLength;
  const totalLen = 2 + kidLen + iv.byteLength + cipher.byteLength + tag.byteLength;
  const out = new Uint8Array(new ArrayBuffer(totalLen));
  out[0] = BINARY_ENVELOPE_VERSION;
  out[1] = kidLen;
  let offset = 2;
  if (kidBytes !== undefined) {
    out.set(kidBytes, offset);
    offset += kidLen;
  }
  out.set(iv, offset);
  offset += iv.byteLength;
  out.set(cipher, offset);
  offset += cipher.byteLength;
  out.set(tag, offset);
  return out;
}

/** Packs `[version=1, kidLen, ...kidBytes, ...iv, ...cipherWithTag]` into a fresh `Uint8Array`. */
export function $packBinaryEnvelopeWithTag(
  kid: string | null,
  iv: Uint8Array,
  cipherWithTag: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const kidBytes = kid === null ? undefined : textEncoder.encode(kid);
  const kidLen = kidBytes === undefined ? 0 : kidBytes.byteLength;
  const totalLen = 2 + kidLen + iv.byteLength + cipherWithTag.byteLength;
  const out = new Uint8Array(new ArrayBuffer(totalLen));
  out[0] = BINARY_ENVELOPE_VERSION;
  out[1] = kidLen;
  let offset = 2;
  if (kidBytes !== undefined) {
    out.set(kidBytes, offset);
    offset += kidLen;
  }
  out.set(iv, offset);
  offset += iv.byteLength;
  out.set(cipherWithTag, offset);
  return out;
}

/** Unpacked binary envelope with a private copy of its payload bytes. */
export interface UnpackedBinaryEnvelope {
  readonly kid: string | null;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly cipherWithTag: Uint8Array<ArrayBuffer>;
  readonly cipher: Uint8Array<ArrayBuffer>;
  readonly tag: Uint8Array<ArrayBuffer>;
}

function $invalidBinaryFormat(ctx: string, description: string): Result<UnpackedBinaryEnvelope> {
  return $err({ message: `${ctx}: Invalid encrypted data format`, description });
}

function $decodeKidBytes(slice: Uint8Array, ctx: string): Result<{ kid: string }> {
  let kid: string;
  try {
    kid = utf8Decoder.decode(slice);
  } catch (error) {
    return $err({
      message: `${ctx}: Invalid encrypted data format`,
      description: error instanceof Error ? "Binary envelope key ID is not valid UTF-8" : "Invalid key ID",
    });
  }
  if (!$isValidKeyId(kid)) {
    return $err({
      message: `${ctx}: Invalid encrypted data format`,
      description: "Binary envelope key ID contains disallowed characters",
    });
  }
  return $ok({ kid });
}

function $decodeBinaryHeaderKid(
  copy: Uint8Array<ArrayBuffer>,
  expectKeyring: boolean,
  ctx: string,
): Result<{ kid: string | null; kidLen: number }> {
  const kidLen = copy[1];
  if (kidLen === undefined || kidLen > MAX_KEY_ID_LENGTH) {
    return $err({
      message: `${ctx}: Invalid encrypted data format`,
      description: "Binary envelope key ID length is out of range",
    });
  }
  if (expectKeyring && kidLen === 0) {
    return $err({
      message: `${ctx}: Keyring requires a versioned ciphertext`,
      description: "Encrypted binary data does not contain a key ID",
    });
  }
  if (!expectKeyring && kidLen > 0) {
    return $err({
      message: `${ctx}: Versioned ciphertext requires a keyring`,
      description: "Pass a keyring instead of a single secret key to decrypt data with a key ID",
    });
  }
  if (kidLen === 0) return $ok({ kid: null, kidLen: 0 });
  if (copy.byteLength < MIN_BINARY_ENVELOPE_BYTES + kidLen) {
    return $err({
      message: `${ctx}: Invalid encrypted data format`,
      description: "Binary ciphertext is truncated",
    });
  }
  const decoded = $decodeKidBytes(copy.subarray(2, 2 + kidLen), ctx);
  if (decoded.error) return $err(decoded.error);
  return $ok({ kid: decoded.kid, kidLen });
}

/** Validates and unpacks a binary AEAD envelope. */
export function $unpackBinaryEnvelope(
  encrypted: unknown,
  expectKeyring: boolean,
  ctx: string,
): Result<UnpackedBinaryEnvelope> {
  if (!(encrypted instanceof Uint8Array)) {
    return $err({
      message: `${ctx}: Encrypted data must be a Uint8Array`,
      description: "Pass the Uint8Array returned by encryptBytes()",
    });
  }
  const copy = new Uint8Array(encrypted);
  if (copy.byteLength < MIN_BINARY_ENVELOPE_BYTES) {
    return $invalidBinaryFormat(ctx, `Expected at least ${MIN_BINARY_ENVELOPE_BYTES} bytes`);
  }
  if (copy[0] !== BINARY_ENVELOPE_VERSION) {
    return $invalidBinaryFormat(ctx, "Unsupported binary envelope version");
  }
  const header = $decodeBinaryHeaderKid(copy, expectKeyring, ctx);
  if (header.error) return $err(header.error);

  const ivStart = 2 + header.kidLen;
  const ctStart = ivStart + GCM_IV_LENGTH;
  const tagStart = copy.byteLength - GCM_TAG_BYTES;
  // `copy` is already private, so subarrays avoid duplicating the ciphertext payload in memory.
  const iv = copy.subarray(ivStart, ctStart);
  const cipherWithTag = copy.subarray(ctStart);
  const cipher = copy.subarray(ctStart, tagStart);
  const tag = copy.subarray(tagStart);
  return $ok({ kid: header.kid, iv, cipherWithTag, cipher, tag });
}

const KEYRING_KEYS = new Set(["platform", "active", "keys"]);

function $validateKeyEntries<TKey>(
  rawKeys: Record<string, unknown>,
  validateKey: (x: unknown) => TKey | null,
  ctx: string,
): Result<{ keys: Readonly<Record<string, TKey>> }> {
  const entries = Object.entries(rawKeys);
  if (entries.length === 0 || entries.length > MAX_KEYRING_KEYS) {
    return $err({
      message: `${ctx}: Keyring must contain between 1 and ${MAX_KEYRING_KEYS} keys`,
      description: `Provide a non-empty keys map with at most ${MAX_KEYRING_KEYS} entries`,
    });
  }
  // Null-prototype map guarantees untrusted key ID lookups cannot hit Object.prototype properties.
  const clean: Record<string, TKey> = {};
  Object.setPrototypeOf(clean, null);
  for (const [kid, value] of entries) {
    if (!$isValidKeyId(kid)) {
      return $err({
        message: `${ctx}: Invalid key ID`,
        description: `Key IDs must be 1 to ${MAX_KEY_ID_LENGTH} ASCII characters matching [A-Za-z0-9_:-]`,
      });
    }
    const validKey = validateKey(value);
    if (validKey === null) {
      return $err({
        message: `${ctx}: Invalid secret key in keyring`,
        description: "Every entry in keys must be a valid secret key for this platform",
      });
    }
    clean[kid] = validKey;
  }
  return $ok({ keys: Object.freeze(clean) });
}

/** Validates `createKeyring` input and returns a frozen null-prototype key map. */
export function $validateKeyringInput<TKey>(
  input: unknown,
  validateKey: (x: unknown) => TKey | null,
  ctx: string,
): Result<{ active: string; keys: Readonly<Record<string, TKey>> }> {
  if (!$isPlainObj<KeyringInput<TKey>>(input)) {
    return $err({
      message: `${ctx}: Input must be a plain object`,
      description: 'Pass an object like { active: "v1", keys: { v1: secretKey } }',
    });
  }
  const active: unknown = input.active;
  if (!$isValidKeyId(active)) {
    return $err({
      message: `${ctx}: Invalid active key ID`,
      description: `Active key ID must be 1 to ${MAX_KEY_ID_LENGTH} ASCII characters matching [A-Za-z0-9_:-]`,
    });
  }
  const rawKeys: unknown = input.keys;
  if (!$isPlainObj(rawKeys)) {
    return $err({
      message: `${ctx}: Keys must be a plain object`,
      description: "Pass a map of key IDs to secret keys like { v1: secretKey }",
    });
  }
  const validated = $validateKeyEntries(rawKeys, validateKey, ctx);
  if (validated.error) return $err(validated.error);
  if (!Object.hasOwn(validated.keys, active)) {
    return $err({
      message: `${ctx}: Active key ID not found in keys`,
      description: "The active key ID must exist in the keys map",
    });
  }
  return $ok({ active, keys: validated.keys });
}

/** Runtime shape check for a keyring created by `createKeyring()`. */
export function $validateKeyringShape<TKey>(
  x: unknown,
  platform: "node" | "web",
  validateKey: (v: unknown) => TKey | null,
): boolean {
  if (!$isObj(x) || x["platform"] !== platform) return false;
  const ownKeys = Object.keys(x);
  if (ownKeys.length !== KEYRING_KEYS.size || !ownKeys.every((k) => KEYRING_KEYS.has(k))) return false;
  const active = x["active"];
  const keys = x["keys"];
  if (!$isValidKeyId(active) || !$isObj(keys)) return false;
  const entries = Object.entries(keys);
  if (entries.length === 0 || entries.length > MAX_KEYRING_KEYS) return false;
  if (!entries.some(([kid]) => kid === active)) return false;
  return entries.every(([kid, value]) => $isValidKeyId(kid) && validateKey(value) !== null);
}
