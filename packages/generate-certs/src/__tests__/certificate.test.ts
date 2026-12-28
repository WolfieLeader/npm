import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import { $certificate, $tbsCertificate } from "~/certificate.js";

import { parseDer } from "./__helpers__.js";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const hasOpenSsl = spawnSync("openssl", ["version"]).status === 0;

/** Independent minimal DER length encoding in hex for assembling the RFC 5280 reference vectors. */
function derLenHex(byteLength: number): string {
  if (byteLength < 0x80) return byteLength.toString(16).padStart(2, "0");
  const bytes: string[] = [];
  for (let n = byteLength; n > 0; n = Math.floor(n / 256)) bytes.unshift((n % 256).toString(16).padStart(2, "0"));
  return `${(0x80 | bytes.length).toString(16)}${bytes.join("")}`;
}

// RFC 5280 DER hex fragments for the certificate structure our encoder produces.
const VERSION_V3 = "a003020102";
const SERIAL_HEX = "0123456789abcdef0123456789abcdef";
const SERIAL_DER = `0210${SERIAL_HEX}`;
const SHA256_WITH_RSA_DER = "300d06092a864886f70d01010b0500";
const CN_LOCALHOST_DER = "30143112301006035504030c096c6f63616c686f7374";
const EXTENSIONS_DER = [
  "a3633061",
  // basicConstraints: critical (01 01 ff), cA omitted (DER omits default FALSE -> empty SEQUENCE 30 00)
  "300c0603551d130101ff04023000",
  // keyUsage: critical (01 01 ff), digitalSignature | keyEncipherment (BIT STRING 5 unused bits, 0xa0)
  "300e0603551d0f0101ff0404030205a0",
  // extKeyUsage: non-critical (default FALSE omitted), serverAuth (1.3.6.1.5.5.7.3.1)
  "30130603551d25040c300a06082b06010505070301",
  // subjectAltName: non-critical, DNS:localhost, IP:127.0.0.1, IP:::1
  "302c0603551d110425302382096c6f63616c686f737487047f000001871000000000000000000000000000000001",
].join("");

interface ValidityVector {
  label: string;
  from: string;
  to: string;
  expectedValidityDer: string;
  expectedOpenSslNotAfter: string;
}

const VALIDITY_VECTORS: readonly ValidityVector[] = [
  {
    label: "UTCTime validity",
    from: "2026-01-02T03:04:05Z",
    to: "2027-01-02T03:04:05Z",
    expectedValidityDer: "301e170d3236303130323033303430355a170d3237303130323033303430355a",
    expectedOpenSslNotAfter: "UTCTIME           :270102030405Z",
  },
  {
    label: "GeneralizedTime from 2050",
    from: "2049-06-01T00:00:00Z",
    to: "2050-06-01T00:00:00Z",
    expectedValidityDer: "3020170d3439303630313030303030305a180f32303530303630313030303030305a",
    expectedOpenSslNotAfter: "GENERALIZEDTIME   :20500601000000Z",
  },
];

function buildSampleCert(from: string, to: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const notBefore = new Date(from);
  const notAfter = new Date(to);
  const spkiDer = crypto.createPublicKey(publicKey).export({ type: "spki", format: "der" });

  const ours = $tbsCertificate({
    serial: Buffer.from(SERIAL_HEX, "hex"),
    notBefore,
    notAfter,
    commonName: "localhost",
    dnsNames: ["localhost"],
    ipAddresses: [Uint8Array.of(127, 0, 0, 1), Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1)],
    subjectPublicKeyInfo: spkiDer,
  });
  const signature = crypto.sign("sha256", ours, privateKey);
  const ourCert = $certificate(ours, signature);
  return { publicKey, notBefore, notAfter, spkiDer, signature, ourCert };
}

// Node and OpenSSL parse leniently: a BOOLEAN of 0x01, an explicit default, or a wrong unused-bit count still
// parses. Comparing against exact RFC 5280 DER vectors and a strict DER reader catches those, while X509Certificate
// and OpenSSL independently verify the parsed certificate fields and signature.
describe("certificate DER matches RFC 5280 byte for byte", () => {
  it.each(VALIDITY_VECTORS)("$label", ({ from, to, expectedValidityDer }) => {
    const { publicKey, notBefore, notAfter, spkiDer, signature, ourCert } = buildSampleCert(from, to);

    const tbsBodyHex = [
      VERSION_V3,
      SERIAL_DER,
      SHA256_WITH_RSA_DER,
      CN_LOCALHOST_DER,
      expectedValidityDer,
      CN_LOCALHOST_DER,
      hex(spkiDer),
      EXTENSIONS_DER,
    ].join("");
    const expectedTbsHex = `30${derLenHex(tbsBodyHex.length / 2)}${tbsBodyHex}`;
    const sigBitStringHex = `03${derLenHex(signature.length + 1)}00${hex(signature)}`;
    const certBodyHex = `${expectedTbsHex}${SHA256_WITH_RSA_DER}${sigBitStringHex}`;
    const expectedCertHex = `30${derLenHex(certBodyHex.length / 2)}${certBodyHex}`;

    expect(hex(ourCert)).toBe(expectedCertHex);
    expect(parseDer(ourCert).tag).toBe(0x30);

    const x509 = new crypto.X509Certificate(ourCert);
    expect(x509.verify(crypto.createPublicKey(publicKey))).toBe(true);
    expect(x509.subject).toBe("CN=localhost");
    expect(x509.issuer).toBe("CN=localhost");
    expect(x509.serialNumber.toLowerCase().replace(/^0+/, "")).toBe(SERIAL_HEX.replace(/^0+/, ""));
    expect(Date.parse(x509.validFrom)).toBe(notBefore.getTime());
    expect(Date.parse(x509.validTo)).toBe(notAfter.getTime());
    expect(x509.ca).toBe(false);
    expect(x509.checkHost("localhost", { subject: "never" })).toBe("localhost");
    expect(x509.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(x509.checkIP("::1")).toBe("::1");
  });

  it.skipIf(!hasOpenSsl).each(VALIDITY_VECTORS)(
    "$label parses cleanly with OpenSSL asn1parse",
    ({ from, to, expectedOpenSslNotAfter }) => {
      const { ourCert } = buildSampleCert(from, to);
      const parsed = execFileSync("openssl", ["asn1parse", "-inform", "DER"], {
        input: Buffer.from(ourCert),
      }).toString();

      expect(parsed).toContain("UTF8STRING        :localhost");
      expect(parsed).toContain("BOOLEAN           :255");
      expect(parsed).toContain(expectedOpenSslNotAfter);
      expect(parsed).toContain("X509v3 Basic Constraints");
      expect(parsed).toContain("X509v3 Key Usage");
      expect(parsed).toContain("X509v3 Extended Key Usage");
      expect(parsed).toContain("X509v3 Subject Alternative Name");
    },
  );
});
