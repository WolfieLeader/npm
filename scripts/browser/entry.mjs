// Runs inside real headless Chromium via `pnpm browser`.
// Bundled by esbuild with `platform: "browser"` and no `node:*` externals — proving zero Node.js imports
// (matching both Browsers and Convex default V8 functions).
import * as web from "cipher-kit/web-api";
import { compress, decompress } from "compress-kit";

import { AAD, SECRET, bytesEqual, runChecks } from "../workers/checks.mjs";

const LARGE_BYTES = 262_144;
const SLICE_OFFSET = 17;

/** @type {Record<string, () => boolean | Promise<boolean>>} */
const browserChecks = {
  "runs in a real browser environment without Node.js globals or native timingSafeEqual": () =>
    typeof globalThis.window === "object" &&
    typeof globalThis.document === "object" &&
    globalThis.isSecureContext &&
    !("Buffer" in globalThis) &&
    !("process" in globalThis) &&
    typeof globalThis.crypto.subtle.timingSafeEqual !== "function",
  "verifyHmac accepts and rejects via the constant-time JS fallback (no native timingSafeEqual)": async () => {
    if (typeof globalThis.crypto.subtle.timingSafeEqual === "function") return false;
    const mac = await web.hmac("fallback compare", "key", { outputEncoding: "hex" });
    const accepted = await web.verifyHmac("fallback compare", mac, "key", { inputEncoding: "hex" });
    const tampered = `${mac.slice(0, -1)}${mac.endsWith("0") ? "1" : "0"}`;
    const refusedTampered = await web.verifyHmac("fallback compare", tampered, "key", { inputEncoding: "hex" });
    const refusedShort = await web.verifyHmac("fallback compare", mac.slice(0, 16), "key", { inputEncoding: "hex" });
    return accepted && !refusedTampered && !refusedShort;
  },
  "encryptBytes / decryptBytes handles a 256 KB payload and sliced Uint8Array view (byteOffset > 0)": async () => {
    const backing = new Uint8Array(LARGE_BYTES + 32);
    for (let i = 0; i < backing.byteLength; i += 1) {
      backing[i] = (i * 31 + 7) % 256;
    }
    const view = backing.subarray(SLICE_OFFSET, SLICE_OFFSET + LARGE_BYTES);
    const aadBacking = new TextEncoder().encode(`xx${AAD}yy`);
    const aadView = aadBacking.subarray(2, 2 + AAD.length);
    const key = await web.createSecretKey(SECRET);
    const sealed = await web.encryptBytes(view, key, { additionalData: aadView });
    const plain = await web.decryptBytes(sealed, key, { additionalData: aadView });
    return view.byteOffset === SLICE_OFFSET && plain.byteLength === LARGE_BYTES && bytesEqual(plain, view);
  },
  "compress / decompress handles a 256 KB string payload": () => {
    const chunk = "browser-compress-check-0123456789-héllo-🌍-";
    const large = chunk.repeat(Math.ceil(LARGE_BYTES / chunk.length));
    const compressed = compress(large);
    return compressed.endsWith(".1.") && decompress(compressed) === large;
  },
  "tryCreateSecretKey reports Chromium's unsupported AES-192-GCM as a clean Result error": async () => {
    const result = await web.tryCreateSecretKey(SECRET, { algorithm: "aes192gcm" });
    return !result.success && result.error.description.includes("192");
  },
};

/** Posts the check report back to the local harness server. */
async function report(payload) {
  await fetch("/result", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

try {
  await report(await runChecks(browserChecks));
} catch (error) {
  await report({ ok: false, lines: [`✖ Uncaught browser error: ${String(error)}`] });
}
