import { $fmtResultErr } from "@internal/helpers";
import type { Result } from "@internal/helpers";

import { $guard } from "~/helpers/guard.js";
import type { DecryptBytesOptions, EncryptBytesOptions, KeyringInput } from "~/helpers/types.js";

import { $decryptBytes, $encryptBytes } from "./node-encrypt-bytes.js";
import { $createKeyring, $isNodeKeyring } from "./node-keyring.js";
import type { NodeKeyring } from "./node-keyring.js";
import type { NodeSecretKey } from "./node-secret-key.js";

/**
 * Checks whether a value is a `NodeKeyring` for the Node.js platform.
 *
 * @param x - The value to check.
 * @returns `true` if `x` is a `NodeKeyring`.
 *
 * @example
 * ```ts
 * isNodeKeyring(ring); // true
 * isNodeKeyring({});   // false
 * ```
 */
export function isNodeKeyring(x: unknown): x is NodeKeyring {
  return $isNodeKeyring(x) !== null;
}

/**
 * Creates a validated, immutable `NodeKeyring` for zero-downtime key rotation (non-throwing).
 *
 * @returns `Result<{ result: NodeKeyring }>` with the keyring or error.
 * @see {@link createKeyring} For full parameter/behavior docs.
 */
export function tryCreateKeyring(input: KeyringInput<NodeSecretKey>): Result<{ result: NodeKeyring }> {
  return $guard("node createKeyring", () => $createKeyring(input));
}

/**
 * Creates a validated, immutable `NodeKeyring` for zero-downtime key rotation.
 *
 * @remarks
 * Encrypting with a keyring uses `keys[active]` and writes a self-describing versioned envelope (`"v1.kid.iv.cipher.tag."`
 * for strings/objects, or a binary header for `encryptBytes`) whose version, key ID, and algorithm are authenticated via
 * AES-GCM additional data. Decrypting with the keyring automatically selects the matching key by `kid`.
 *
 * @param input - `{ active, keys }` where `active` is a key present in `keys` and every key ID matches `[A-Za-z0-9_:-]{1,64}`.
 * @returns The frozen `NodeKeyring`.
 * @throws {Error} If any key ID, active key, or secret key is invalid.
 *
 * @example
 * ```ts
 * const k1 = createSecretKey(secret1);
 * const k2 = createSecretKey(secret2);
 * const ring = createKeyring({ active: "k2", keys: { k1, k2 } });
 * ```
 *
 * @see {@link tryCreateKeyring} Non-throwing variant returning `Result`.
 */
export function createKeyring(input: KeyringInput<NodeSecretKey>): NodeKeyring {
  const { result, error } = tryCreateKeyring(input);
  if (error) throw new Error($fmtResultErr(error));
  return result;
}

/**
 * Encrypts raw bytes using AES-GCM (non-throwing).
 *
 * @returns `Result<{ result: Uint8Array<ArrayBuffer> }>` with the encrypted binary envelope or error.
 * @see {@link encryptBytes} For full parameter/behavior docs.
 */
export function tryEncryptBytes(
  data: Uint8Array,
  secretKey: NodeSecretKey | NodeKeyring,
  options: EncryptBytesOptions = {},
): Result<{ result: Uint8Array<ArrayBuffer> }> {
  return $guard("node encryptBytes", () => $encryptBytes(data, secretKey, options));
}

/**
 * Encrypts raw bytes (`Uint8Array` or `Buffer`) using AES-GCM without UTF-8 or base64 overhead.
 *
 * @remarks
 * Accepts arbitrary byte sequences including empty `Uint8Array(0)`. Output is a self-describing versioned binary
 * envelope (`[version=1, kidLen, ...kidBytes, iv(12), ciphertext, tag(16)]`) whose envelope header, algorithm, and
 * optional `additionalData` are authenticated. Cross-platform compatible with `webKit.decryptBytes`.
 *
 * @param data - Raw bytes to encrypt.
 * @param secretKey - A `NodeSecretKey` or `NodeKeyring`.
 * @param options - Optional `additionalData` (AAD).
 * @returns A `Uint8Array` containing the encrypted binary envelope.
 * @throws {Error} If the input, key, or options are invalid, or encryption fails.
 *
 * @example
 * ```ts
 * const key = createSecretKey("my-32-char-high-entropy-secret!!");
 * const sealed = encryptBytes(new Uint8Array([0, 255, 42]), key, { additionalData: "blob:1" });
 * const plain = decryptBytes(sealed, key, { additionalData: "blob:1" });
 * ```
 *
 * @see {@link tryEncryptBytes} Non-throwing variant returning `Result`.
 */
export function encryptBytes(
  data: Uint8Array,
  secretKey: NodeSecretKey | NodeKeyring,
  options: EncryptBytesOptions = {},
): Uint8Array<ArrayBuffer> {
  const { result, error } = tryEncryptBytes(data, secretKey, options);
  if (error) throw new Error($fmtResultErr(error));
  return result;
}

/**
 * Decrypts a binary envelope created by `encryptBytes` (non-throwing).
 *
 * @returns `Result<{ result: Uint8Array<ArrayBuffer> }>` with the decrypted bytes or error.
 * @see {@link decryptBytes} For full parameter/behavior docs.
 */
export function tryDecryptBytes(
  encrypted: Uint8Array,
  secretKey: NodeSecretKey | NodeKeyring,
  options: DecryptBytesOptions = {},
): Result<{ result: Uint8Array<ArrayBuffer> }> {
  return $guard("node decryptBytes", () => $decryptBytes(encrypted, secretKey, options));
}

/**
 * Decrypts a binary envelope created by `encryptBytes`.
 *
 * @remarks
 * Verifies the envelope header, algorithm, optional `additionalData`, and AES-GCM authentication tag before returning
 * the plaintext bytes. Cross-platform compatible with `webKit.encryptBytes`.
 *
 * @param encrypted - The `Uint8Array` produced by `encryptBytes`.
 * @param secretKey - The `NodeSecretKey` or `NodeKeyring` used for decryption.
 * @param options - Optional `additionalData` (must match what was passed to `encryptBytes`).
 * @returns The decrypted bytes as a fresh `Uint8Array`.
 * @throws {Error} If the input, key, header, or authentication tag is invalid.
 *
 * @example
 * ```ts
 * const plain = decryptBytes(sealed, key, { additionalData: "blob:1" });
 * ```
 *
 * @see {@link tryDecryptBytes} Non-throwing variant returning `Result`.
 */
export function decryptBytes(
  encrypted: Uint8Array,
  secretKey: NodeSecretKey | NodeKeyring,
  options: DecryptBytesOptions = {},
): Uint8Array<ArrayBuffer> {
  const { result, error } = tryDecryptBytes(encrypted, secretKey, options);
  if (error) throw new Error($fmtResultErr(error));
  return result;
}
