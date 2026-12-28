import { $err, $fmtError, $isPlainObj, $ok } from "@internal/helpers";
import type { Result } from "@internal/helpers";

import { GCM_IV_LENGTH } from "~/helpers/consts.js";
import {
  $buildEnvelopeAad,
  $packBinaryEnvelopeWithTag,
  $unpackBinaryEnvelope,
  ENVELOPE_DOMAIN,
} from "~/helpers/envelope.js";
import type { DecryptBytesOptions, EncryptBytesOptions } from "~/helpers/types.js";
import { $resolveAdditionalData } from "~/helpers/validate.js";

import { $isWebKeyring } from "./web-keyring.js";
import type { WebKeyring } from "./web-keyring.js";
import { $isWebSecretKey } from "./web-secret-key.js";
import type { WebSecretKey } from "./web-secret-key.js";

const INVALID_KEY_OR_KEYRING =
  "Expected a WebSecretKey from webKit.createSecretKey() or a WebKeyring from webKit.createKeyring()";

interface ResolvedEncryptTarget {
  readonly key: WebSecretKey;
  readonly kid: string | null;
}

function $resolveEncryptTarget(keyOrKeyring: WebSecretKey | WebKeyring, ctx: string): Result<ResolvedEncryptTarget> {
  const single = $isWebSecretKey(keyOrKeyring);
  if (single !== null) return $ok({ key: single, kid: null });
  const ring = $isWebKeyring(keyOrKeyring);
  if (ring !== null) {
    const activeKey = ring.keys[ring.active];
    if (activeKey !== undefined) return $ok({ key: activeKey, kid: ring.active });
  }
  return $err({ message: `${ctx}: Invalid secret key`, description: INVALID_KEY_OR_KEYRING });
}

export async function $encryptBytes(
  data: Uint8Array,
  secretKey: WebSecretKey | WebKeyring,
  options: EncryptBytesOptions,
): Promise<Result<{ result: Uint8Array<ArrayBuffer> }>> {
  const ctx = "web encryptBytes";
  if (!(data instanceof Uint8Array)) {
    return $err({
      message: `${ctx}: Data must be a Uint8Array`,
      description: "Pass a Uint8Array containing the bytes to encrypt",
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
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(GCM_IV_LENGTH));
    const domain = target.kid === null ? ENVELOPE_DOMAIN.binSingle : ENVELOPE_DOMAIN.binKeyring;
    const envelopeAad = $buildEnvelopeAad(domain, target.kid ?? "", target.key.algorithm, aad);
    const cipherWithTag = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: target.key.injected.web, iv, additionalData: envelopeAad },
        target.key.key,
        plaintext,
      ),
    );
    return $ok({ result: $packBinaryEnvelopeWithTag(target.kid, iv, cipherWithTag) });
  } catch (error) {
    return $err({ message: `${ctx}: Failed to encrypt data`, description: $fmtError(error) });
  } finally {
    plaintext.fill(0);
  }
}

interface DecryptKeySelection {
  readonly key: WebSecretKey;
  readonly domain: typeof ENVELOPE_DOMAIN.binSingle | typeof ENVELOPE_DOMAIN.binKeyring;
  readonly kid: string;
}

function $selectDecryptKey(
  single: WebSecretKey | null,
  ring: WebKeyring | null,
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

export async function $decryptBytes(
  encrypted: Uint8Array,
  secretKey: WebSecretKey | WebKeyring,
  options: DecryptBytesOptions,
): Promise<Result<{ result: Uint8Array<ArrayBuffer> }>> {
  const ctx = "web decryptBytes";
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

  const single = $isWebSecretKey(secretKey);
  const ring = single === null ? $isWebKeyring(secretKey) : null;
  if (single === null && ring === null) {
    return $err({ message: `${ctx}: Invalid secret key`, description: INVALID_KEY_OR_KEYRING });
  }

  const unpacked = $unpackBinaryEnvelope(encrypted, ring !== null, ctx);
  if (unpacked.error) return $err(unpacked.error);

  const selected = $selectDecryptKey(single, ring, unpacked.kid, ctx);
  if (selected.error) return $err(selected.error);

  const envelopeAad = $buildEnvelopeAad(selected.domain, selected.kid, selected.key.algorithm, aad);
  try {
    const decrypted = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        { name: selected.key.injected.web, iv: unpacked.iv, additionalData: envelopeAad },
        selected.key.key,
        unpacked.cipherWithTag,
      ),
    );
    return $ok({ result: decrypted });
  } catch (error) {
    return $err({ message: `${ctx}: Failed to decrypt data`, description: $fmtError(error) });
  }
}
