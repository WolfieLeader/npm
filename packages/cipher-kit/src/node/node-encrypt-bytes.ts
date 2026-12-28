import { Buffer } from "node:buffer";
import nodeCrypto from "node:crypto";

import { $err, $fmtError, $isPlainObj, $ok } from "@internal/helpers";
import type { Result } from "@internal/helpers";

import { GCM_IV_LENGTH } from "~/helpers/consts.js";
import { $buildEnvelopeAad, $packBinaryEnvelope, $unpackBinaryEnvelope, ENVELOPE_DOMAIN } from "~/helpers/envelope.js";
import type { DecryptBytesOptions, EncryptBytesOptions } from "~/helpers/types.js";
import { $resolveAdditionalData } from "~/helpers/validate.js";

import { $isNodeKeyring } from "./node-keyring.js";
import type { NodeKeyring } from "./node-keyring.js";
import { $isNodeSecretKey } from "./node-secret-key.js";
import type { NodeSecretKey } from "./node-secret-key.js";

const INVALID_KEY_OR_KEYRING =
  "Expected a NodeSecretKey from nodeKit.createSecretKey() or a NodeKeyring from nodeKit.createKeyring()";

interface ResolvedEncryptTarget {
  readonly key: NodeSecretKey;
  readonly kid: string | null;
}

function $resolveEncryptTarget(keyOrKeyring: NodeSecretKey | NodeKeyring, ctx: string): Result<ResolvedEncryptTarget> {
  const single = $isNodeSecretKey(keyOrKeyring);
  if (single !== null) return $ok({ key: single, kid: null });
  const ring = $isNodeKeyring(keyOrKeyring);
  if (ring !== null) {
    const activeKey = ring.keys[ring.active];
    if (activeKey !== undefined) return $ok({ key: activeKey, kid: ring.active });
  }
  return $err({ message: `${ctx}: Invalid secret key`, description: INVALID_KEY_OR_KEYRING });
}

export function $encryptBytes(
  data: Uint8Array,
  secretKey: NodeSecretKey | NodeKeyring,
  options: EncryptBytesOptions,
): Result<{ result: Uint8Array<ArrayBuffer> }> {
  const ctx = "node encryptBytes";
  if (!(data instanceof Uint8Array)) {
    return $err({
      message: `${ctx}: Data must be a Uint8Array`,
      description: "Pass a Uint8Array (or Buffer) containing the bytes to encrypt",
    });
  }
  if (!$isPlainObj<EncryptBytesOptions>(options)) {
    return $err({
      message: `${ctx}: Options must be a plain object`,
      description: 'Pass an object like { additionalData: "context" }',
    });
  }
  const { aad, error: aadError } = $resolveAdditionalData(options.additionalData, ctx);
  if (aadError) return $err(aadError);

  const target = $resolveEncryptTarget(secretKey, ctx);
  if (target.error) return $err(target.error);

  const plaintext = new Uint8Array(data);
  try {
    const iv = nodeCrypto.randomBytes(GCM_IV_LENGTH);
    const domain = target.kid === null ? ENVELOPE_DOMAIN.binSingle : ENVELOPE_DOMAIN.binKeyring;
    const envelopeAad = $buildEnvelopeAad(domain, target.kid ?? "", target.key.algorithm, aad);
    const cipher = nodeCrypto.createCipheriv(target.key.injected.node, target.key.key, iv);
    cipher.setAAD(envelopeAad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return $ok({ result: $packBinaryEnvelope(target.kid, iv, encrypted, tag) });
  } catch (error) {
    return $err({ message: `${ctx}: Failed to encrypt data`, description: $fmtError(error) });
  } finally {
    plaintext.fill(0);
  }
}

interface DecryptKeySelection {
  readonly key: NodeSecretKey;
  readonly domain: typeof ENVELOPE_DOMAIN.binSingle | typeof ENVELOPE_DOMAIN.binKeyring;
  readonly kid: string;
}

function $selectDecryptKey(
  single: NodeSecretKey | null,
  ring: NodeKeyring | null,
  kid: string | null,
  ctx: string,
): Result<DecryptKeySelection> {
  if (single !== null) {
    return $ok({ key: single, domain: ENVELOPE_DOMAIN.binSingle, kid: "" });
  }
  if (ring !== null && kid !== null && Object.hasOwn(ring.keys, kid)) {
    const found = ring.keys[kid];
    if (found !== undefined) return $ok({ key: found, domain: ENVELOPE_DOMAIN.binKeyring, kid });
  }
  return $err({
    message: `${ctx}: Unknown key ID`,
    description: "The ciphertext key ID was not found in the keyring",
  });
}

function $decipherBytes(
  unpacked: {
    readonly iv: Uint8Array<ArrayBuffer>;
    readonly cipher: Uint8Array<ArrayBuffer>;
    readonly tag: Uint8Array<ArrayBuffer>;
  },
  selected: DecryptKeySelection,
  aad: Uint8Array<ArrayBuffer> | undefined,
  ctx: string,
): Result<{ result: Uint8Array<ArrayBuffer> }> {
  const envelopeAad = $buildEnvelopeAad(selected.domain, selected.kid, selected.key.algorithm, aad);
  let chunk: Buffer | undefined;
  let tail: Buffer | undefined;
  let decrypted: Buffer | undefined;
  try {
    const decipher = nodeCrypto.createDecipheriv(selected.key.injected.node, selected.key.key, unpacked.iv);
    decipher.setAuthTag(unpacked.tag);
    decipher.setAAD(envelopeAad);
    chunk = decipher.update(unpacked.cipher);
    tail = decipher.final();
    decrypted = Buffer.concat([chunk, tail]);
    return $ok({ result: new Uint8Array(decrypted) });
  } catch (error) {
    return $err({ message: `${ctx}: Failed to decrypt data`, description: $fmtError(error) });
  } finally {
    chunk?.fill(0);
    tail?.fill(0);
    decrypted?.fill(0);
  }
}

export function $decryptBytes(
  encrypted: Uint8Array,
  secretKey: NodeSecretKey | NodeKeyring,
  options: DecryptBytesOptions,
): Result<{ result: Uint8Array<ArrayBuffer> }> {
  const ctx = "node decryptBytes";
  if (!(encrypted instanceof Uint8Array)) {
    return $err({
      message: `${ctx}: Encrypted data must be a Uint8Array`,
      description: "Pass the Uint8Array returned by encryptBytes()",
    });
  }
  if (!$isPlainObj<DecryptBytesOptions>(options)) {
    return $err({
      message: `${ctx}: Options must be a plain object`,
      description: 'Pass an object like { additionalData: "context" }',
    });
  }
  const { aad, error: aadError } = $resolveAdditionalData(options.additionalData, ctx);
  if (aadError) return $err(aadError);

  const single = $isNodeSecretKey(secretKey);
  const ring = single === null ? $isNodeKeyring(secretKey) : null;
  if (single === null && ring === null) {
    return $err({ message: `${ctx}: Invalid secret key`, description: INVALID_KEY_OR_KEYRING });
  }

  const unpacked = $unpackBinaryEnvelope(encrypted, ring !== null, ctx);
  if (unpacked.error) return $err(unpacked.error);

  const selected = $selectDecryptKey(single, ring, unpacked.kid, ctx);
  if (selected.error) return $err(selected.error);

  return $decipherBytes(unpacked, selected, aad, ctx);
}
