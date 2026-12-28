// Runs inside workerd with nodejs_compat, which provides node:crypto. Adds the root entry and the Node kit.
// nodejs_compat is the default from compatibility date 2026-08-04, so no flag is needed.
import { getKeyId, nodeKit, webKit } from "cipher-kit";

import {
  AAD,
  BINARY_PAYLOAD,
  NODE_AAD_CIPHERTEXT,
  NODE_BYTES_ENVELOPE,
  NODE_CIPHERTEXT,
  NODE_KEYRING_BYTES_ENVELOPE,
  NODE_KEYRING_CIPHERTEXT,
  SECRET,
  SECRET_V2,
  TEXT,
  bytesEqual,
  run,
  workersOnlyChecks,
} from "./checks.mjs";

/** @type {Record<string, () => boolean | Promise<boolean>>} */
const compatChecks = {
  ...workersOnlyChecks,
  "nodeKit decrypts a Node ciphertext": () =>
    nodeKit.decrypt(NODE_CIPHERTEXT, nodeKit.createSecretKey(SECRET)) === TEXT,
  "nodeKit hashPassword at the deployed Workers PBKDF2 cap of 100,000 iterations": () => {
    const { result, salt } = nodeKit.hashPassword("correct horse", { iterations: 100_000 });
    return nodeKit.verifyPassword("correct horse", result, salt, { iterations: 100_000 });
  },
  "nodeKit hmac matches webKit, and each verifies the other": async () => {
    const fromNode = nodeKit.hmac("héllo", SECRET, { digest: "sha512", length: 16 });
    const fromWeb = await webKit.hmac("héllo", SECRET, { digest: "sha512", length: 16 });
    return (
      fromNode === fromWeb &&
      nodeKit.verifyHmac("héllo", fromWeb, SECRET, { digest: "sha512", length: 16 }) &&
      (await webKit.verifyHmac("héllo", fromNode, SECRET, { digest: "sha512", length: 16 }))
    );
  },
  "nodeKit randomToken, randomCode and UUIDv7": () =>
    /^[\w-]{43}$/.test(nodeKit.randomToken()) &&
    /^\d{6}$/.test(nodeKit.randomCode()) &&
    /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(nodeKit.generateUuid({ version: 7 })),
  "nodeKit decrypts a Node ciphertext made with additional data": () =>
    nodeKit.decrypt(NODE_AAD_CIPHERTEXT, nodeKit.createSecretKey(SECRET), { additionalData: AAD }) === TEXT,
  "nodeKit decrypts Node binary and keyring envelopes": () => {
    const key = nodeKit.createSecretKey(SECRET);
    const ring = nodeKit.createKeyring({ active: "k1", keys: { k1: key } });
    return (
      nodeKit.isNodeKeyring(ring) &&
      bytesEqual(nodeKit.decryptBytes(NODE_BYTES_ENVELOPE, key, { additionalData: AAD }), BINARY_PAYLOAD) &&
      nodeKit.decrypt(NODE_KEYRING_CIPHERTEXT, ring, { additionalData: AAD }) === TEXT &&
      bytesEqual(nodeKit.decryptBytes(NODE_KEYRING_BYTES_ENVELOPE, ring, { additionalData: AAD }), BINARY_PAYLOAD)
    );
  },
  "nodeKit encryptBytes / decryptBytes round trip for empty, binary, and sliced views": () => {
    const key = nodeKit.createSecretKey(SECRET);
    const empty = nodeKit.decryptBytes(nodeKit.encryptBytes(new Uint8Array(0), key), key);
    const view = new Uint8Array([9, 9, 0x00, 0xff, 0x42, 0x80, 9, 9]).subarray(2, 6);
    const sealed = nodeKit.encryptBytes(view, key, { additionalData: AAD });
    const ok = nodeKit.tryDecryptBytes(sealed, key, { additionalData: AAD });
    const bad = nodeKit.tryDecryptBytes(sealed, key, { additionalData: "record:43" });
    return empty.byteLength === 0 && ok.success && bytesEqual(ok.result, view) && !bad.success;
  },
  "nodeKit keyring rotation and unknown keyId refusal": () => {
    const k1 = nodeKit.createSecretKey(SECRET, { algorithm: "aes128gcm" });
    const k2 = nodeKit.createSecretKey(SECRET_V2, { algorithm: "aes256gcm" });
    const ringV1 = nodeKit.createKeyring({ active: "k1", keys: { k1 } });
    const ringV2 = nodeKit.createKeyring({ active: "k2", keys: { k1, k2 } });
    const ringOnlyV2 = nodeKit.createKeyring({ active: "k2", keys: { k2 } });
    const oldStr = nodeKit.encrypt(TEXT, ringV1, { additionalData: AAD });
    const newStr = nodeKit.encrypt(TEXT, ringV2, { additionalData: AAD });
    const oldBytes = nodeKit.encryptBytes(BINARY_PAYLOAD, ringV1, { additionalData: AAD });
    const unknownStr = nodeKit.tryDecrypt(oldStr, ringOnlyV2, { additionalData: AAD });
    const unknownBytes = nodeKit.tryDecryptBytes(oldBytes, ringOnlyV2, { additionalData: AAD });
    return (
      getKeyId(oldStr) === "k1" &&
      getKeyId(newStr) === "k2" &&
      getKeyId(oldBytes) === "k1" &&
      nodeKit.decrypt(oldStr, ringV2, { additionalData: AAD }) === TEXT &&
      nodeKit.decrypt(newStr, ringV2, { additionalData: AAD }) === TEXT &&
      bytesEqual(nodeKit.decryptBytes(oldBytes, ringV2, { additionalData: AAD }), BINARY_PAYLOAD) &&
      !unknownStr.success &&
      !unknownBytes.success
    );
  },
  "webKit decrypts nodeKit output made with additional data": async () => {
    const ciphertext = nodeKit.encrypt("cross", nodeKit.createSecretKey(SECRET), { additionalData: AAD });
    const key = await webKit.createSecretKey(SECRET);
    return (await webKit.decrypt(ciphertext, key, { additionalData: AAD })) === "cross";
  },
  "webKit decrypts nodeKit output": async () => {
    const ciphertext = nodeKit.encrypt("cross", nodeKit.createSecretKey(SECRET));
    return (await webKit.decrypt(ciphertext, await webKit.createSecretKey(SECRET))) === "cross";
  },
  "webKit and nodeKit interoperate on encryptBytes / decryptBytes": async () => {
    const nodeKey = nodeKit.createSecretKey(SECRET);
    const webKey = await webKit.createSecretKey(SECRET);
    const fromNode = nodeKit.encryptBytes(BINARY_PAYLOAD, nodeKey, { additionalData: AAD });
    const view = new Uint8Array([7, 0x00, 0xaa, 0xff, 7]).subarray(1, 4);
    const fromWeb = await webKit.encryptBytes(view, webKey, { additionalData: AAD });
    return (
      bytesEqual(await webKit.decryptBytes(fromNode, webKey, { additionalData: AAD }), BINARY_PAYLOAD) &&
      bytesEqual(nodeKit.decryptBytes(fromWeb, nodeKey, { additionalData: AAD }), view)
    );
  },
  "webKit and nodeKit interoperate on keyring string and binary envelopes": async () => {
    const nodeRing = nodeKit.createKeyring({
      active: "k2",
      keys: { k1: nodeKit.createSecretKey(SECRET), k2: nodeKit.createSecretKey(SECRET_V2) },
    });
    const webRing = webKit.createKeyring({
      active: "k2",
      keys: { k1: await webKit.createSecretKey(SECRET), k2: await webKit.createSecretKey(SECRET_V2) },
    });
    const nodeStr = nodeKit.encrypt(TEXT, nodeRing, { additionalData: AAD });
    const webStr = await webKit.encrypt(TEXT, webRing, { additionalData: AAD });
    const nodeBytes = nodeKit.encryptBytes(BINARY_PAYLOAD, nodeRing, { additionalData: AAD });
    const webBytes = await webKit.encryptBytes(BINARY_PAYLOAD, webRing, { additionalData: AAD });
    return (
      (await webKit.decrypt(nodeStr, webRing, { additionalData: AAD })) === TEXT &&
      nodeKit.decrypt(webStr, nodeRing, { additionalData: AAD }) === TEXT &&
      bytesEqual(await webKit.decryptBytes(nodeBytes, webRing, { additionalData: AAD }), BINARY_PAYLOAD) &&
      bytesEqual(nodeKit.decryptBytes(webBytes, nodeRing, { additionalData: AAD }), BINARY_PAYLOAD)
    );
  },
};

export default {
  test() {
    return run(compatChecks);
  },
};
