import crypto from "node:crypto";

import {
  $ascii,
  $bitString,
  $explicit,
  $implicit,
  $octetString,
  $oid,
  $sequence,
  $set,
  $time,
  $unsignedInteger,
  $utf8String,
  DER_NULL,
  DER_TRUE,
} from "~/der.js";

const OID_COMMON_NAME = "2.5.4.3";
const OID_ORGANIZATION_NAME = "2.5.4.10";
const OID_SHA256_WITH_RSA = "1.2.840.113549.1.1.11";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_SUBJECT_ALT_NAME = "2.5.29.17";

const SHA256_WITH_RSA = $sequence($oid(OID_SHA256_WITH_RSA), DER_NULL);
const VERSION_3 = $explicit(0, $unsignedInteger(Uint8Array.of(2)));

export const ONE_YEAR_MS: number = 365 * 24 * 60 * 60 * 1000;
const IPV4_LOOPBACK: Uint8Array = Uint8Array.of(127, 0, 0, 1);
const IPV6_LOOPBACK: Uint8Array = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1);

interface TestSubject {
  commonName?: string;
  organizationName?: string;
}

interface TestSans {
  dns?: readonly string[];
  ips?: readonly Uint8Array[];
}

interface TestIssuer {
  subject: TestSubject;
  keyPem: string;
}

export interface TestCertSpec {
  modulusLength?: number;
  serial?: Uint8Array;
  notBefore?: Date;
  notAfter?: Date;
  subject?: TestSubject;
  issuer?: TestIssuer;
  sans?: TestSans | false;
  isCa?: boolean;
}

export interface TestCertResult {
  keyPem: string;
  certPem: string;
  subject: TestSubject;
}

const LOCAL_SANS: TestSans = {
  dns: ["localhost"],
  ips: [IPV4_LOOPBACK, IPV6_LOOPBACK],
};

function $encodeRdn(oid: string, text: string): Uint8Array {
  const attr = $sequence($oid(oid), $utf8String(text));
  return $set(attr);
}

function $encodeName(subject: TestSubject): Uint8Array {
  const rdns: Uint8Array[] = [];
  if (subject.commonName !== undefined) rdns.push($encodeRdn(OID_COMMON_NAME, subject.commonName));
  if (subject.organizationName !== undefined) rdns.push($encodeRdn(OID_ORGANIZATION_NAME, subject.organizationName));
  return $sequence(...rdns);
}

function $encodeExt(oid: string, value: Uint8Array): Uint8Array {
  return $sequence($oid(oid), $octetString(value));
}

function $encodeExtensions(spec: TestCertSpec): Uint8Array[] {
  const exts: Uint8Array[] = [];
  if (spec.isCa === true) {
    exts.push($encodeExt(OID_BASIC_CONSTRAINTS, $sequence(DER_TRUE)));
  }
  if (spec.sans !== false) {
    const sans = spec.sans ?? LOCAL_SANS;
    const dns = (sans.dns ?? []).map((name) => $implicit(2, $ascii(name)));
    const ips = (sans.ips ?? []).map((address) => $implicit(7, address));
    exts.push($encodeExt(OID_SUBJECT_ALT_NAME, $sequence(...dns, ...ips)));
  }
  return exts;
}

function $toPem(label: string, der: Uint8Array): string {
  const base64 = Buffer.from(der).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 64) lines.push(base64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** Builds a self-signed or CA-signed X.509 v3 test fixture using native `node:crypto`. */
export function makeTestCert(spec: TestCertSpec = {}): TestCertResult {
  const {
    modulusLength = 2048,
    serial = Uint8Array.of(0x0a),
    notBefore = new Date(Date.now() - 60_000),
    notAfter = new Date(Date.now() + ONE_YEAR_MS),
    subject = { commonName: "localhost" },
    issuer,
  } = spec;

  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });

  const issuerSubject = issuer === undefined ? subject : issuer.subject;
  const signingKey = issuer === undefined ? privateKey : issuer.keyPem;
  const extensions = $encodeExtensions(spec);
  const validity = $sequence($time(notBefore), $time(notAfter));

  const tbsItems: Uint8Array[] = [
    VERSION_3,
    $unsignedInteger(serial),
    SHA256_WITH_RSA,
    $encodeName(issuerSubject),
    validity,
    $encodeName(subject),
    publicKey,
  ];
  if (extensions.length > 0) tbsItems.push($explicit(3, $sequence(...extensions)));

  const tbs = $sequence(...tbsItems);
  const signature = crypto.sign("sha256", tbs, signingKey);
  const certDer = $sequence(tbs, SHA256_WITH_RSA, $bitString(signature));
  return { keyPem: privateKey, certPem: $toPem("CERTIFICATE", certDer), subject };
}

/** Builds a self-signed CA test fixture for testing CA-issued leaf certificates. */
export function makeTestCa(): TestCertResult {
  return makeTestCert({
    serial: Uint8Array.of(0x01),
    subject: { organizationName: "dev CA" },
    sans: false,
    isCa: true,
  });
}

export interface DerElement {
  tag: number;
  value: Uint8Array;
  children: DerElement[];
}

export interface ParsedExtension {
  critical: boolean;
  value: Uint8Array;
}

export type SanEntry = { type: 2; value: string } | { type: 7; ip: string };

function $readLength(bytes: Uint8Array, offset: number): { length: number; headerBytes: number } {
  const first = bytes[offset];
  if (first === undefined) throw new RangeError("Truncated DER length");
  if (first < 0x80) return { length: first, headerBytes: 1 };

  const count = first & 0x7f;
  if (count === 0) throw new Error("DER forbids indefinite length");
  if (offset + 1 + count > bytes.length) throw new RangeError("Truncated DER long length");
  if (bytes[offset + 1] === 0) throw new Error("DER length must be minimal");

  let length = 0;
  for (let i = 0; i < count; i++) length = length * 256 + (bytes[offset + 1 + i] ?? 0);
  if (length < 0x80) throw new Error("DER length must use short form below 128");
  return { length, headerBytes: 1 + count };
}

function $validateBoolean(value: Uint8Array): void {
  if (value.length !== 1 || (value[0] !== 0x00 && value[0] !== 0xff)) {
    throw new Error("DER BOOLEAN must be 0x00 or 0xff");
  }
}

function $validateInteger(value: Uint8Array): void {
  if (value.length === 0) throw new Error("DER INTEGER cannot be empty");
  const second = value[1];
  if (second === undefined) return;
  const first = value[0] ?? 0;
  const redundantZero = first === 0x00 && (second & 0x80) === 0;
  const redundantOnes = first === 0xff && (second & 0x80) !== 0;
  if (redundantZero || redundantOnes) throw new Error("DER INTEGER must be minimal");
}

function $validateBitString(value: Uint8Array): void {
  const unused = value[0];
  if (unused === undefined || unused > 7 || (value.length === 1 && unused !== 0)) {
    throw new Error("Invalid DER BIT STRING unused-bit count");
  }
  const last = value.at(-1) ?? 0;
  if (unused > 0 && (last & ((1 << unused) - 1)) !== 0) {
    throw new Error("DER BIT STRING unused trailing bits must be zero");
  }
}

function $validatePrimitive(tag: number, value: Uint8Array): void {
  if (tag === 0x01) $validateBoolean(value);
  else if (tag === 0x02) $validateInteger(value);
  else if (tag === 0x03) $validateBitString(value);
}

function $readNode(bytes: Uint8Array, offset: number): { element: DerElement; nextOffset: number } {
  const tag = bytes[offset];
  if (tag === undefined) throw new RangeError("Truncated DER tag");
  const { length, headerBytes } = $readLength(bytes, offset + 1);
  const start = offset + 1 + headerBytes;
  const end = start + length;
  if (end > bytes.length) throw new RangeError("Truncated DER value");

  const value = bytes.subarray(start, end);
  const children: DerElement[] = [];
  if ((tag & 0x20) === 0) {
    $validatePrimitive(tag, value);
  } else {
    let cursor = 0;
    while (cursor < value.length) {
      const child = $readNode(value, cursor);
      children.push(child.element);
      cursor = child.nextOffset;
    }
  }
  return { element: { tag, value, children }, nextOffset: end };
}

/** Strictly parses one DER element and rejects non-canonical lengths, booleans, integers, bit strings, or trailing bytes. */
export function parseDer(bytes: Uint8Array): DerElement {
  const { element, nextOffset } = $readNode(bytes, 0);
  if (nextOffset !== bytes.length) throw new Error("Unexpected trailing DER bytes");
  return element;
}

/** Decodes DER OBJECT IDENTIFIER value bytes into dotted notation. */
export function decodeOid(value: Uint8Array): string {
  const first = value[0];
  if (first === undefined) throw new Error("Empty OID");
  const arcs: number[] = [Math.floor(first / 40), first % 40];
  let current = 0;
  for (let i = 1; i < value.length; i++) {
    const byte = value[i] ?? 0;
    current = current * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      arcs.push(current);
      current = 0;
    }
  }
  return arcs.join(".");
}

/** Returns the raw DER INTEGER value bytes of a certificate's serialNumber. */
export function readCertSerial(der: Uint8Array): Uint8Array {
  const tbs = parseDer(der).children[0];
  const serial = tbs?.children[1];
  if (serial?.tag !== 0x02) throw new Error("Missing certificate serialNumber INTEGER");
  return serial.value;
}

function $expectTag(node: DerElement | undefined, tag: number, label: string): DerElement {
  if (node?.tag !== tag) throw new Error(`Malformed ${label}`);
  return node;
}

function $parseExtension(ext: DerElement): [string, ParsedExtension] {
  const oid = decodeOid($expectTag(ext.children[0], 0x06, "extension OID").value);
  if (ext.children.length === 2) {
    const value = $expectTag(ext.children[1], 0x04, "extension value").value;
    return [oid, { critical: false, value }];
  }
  if (ext.children.length === 3) {
    const crit = $expectTag(ext.children[1], 0x01, "extension critical flag");
    if (crit.value[0] !== 0xff) throw new Error("DER extension critical flag must be omitted when FALSE");
    const value = $expectTag(ext.children[2], 0x04, "extension value").value;
    return [oid, { critical: true, value }];
  }
  throw new Error("Unexpected extension field count");
}

/** Parses a certificate's X.509 v3 extensions keyed by dotted OID. */
export function readCertExtensions(der: Uint8Array): Map<string, ParsedExtension> {
  const tbs = parseDer(der).children[0];
  const extWrapper = tbs?.children.find((child) => child.tag === 0xa3);
  const extSeq = extWrapper?.children[0];
  if (extSeq === undefined) return new Map();
  return new Map(extSeq.children.map((ext) => $parseExtension(ext)));
}

/** Returns an extension by OID or throws when absent. */
export function requireExtension(extensions: ReadonlyMap<string, ParsedExtension>, oid: string): ParsedExtension {
  const ext = extensions.get(oid);
  if (ext === undefined) throw new Error(`Missing extension ${oid}`);
  return ext;
}

function $formatIp(bytes: Uint8Array): string {
  if (bytes.length === 4) return Array.from(bytes).join(".");
  if (bytes.length === 16) {
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
    }
    return new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1);
  }
  throw new Error("IP GeneralName must be 4 or 16 bytes");
}

/** Parses a SubjectAltName extension value into DNS (type 2) and IP (type 7) entries. */
export function readSanEntries(sanExtValue: Uint8Array): SanEntry[] {
  const seq = parseDer(sanExtValue);
  const entries: SanEntry[] = [];
  for (const child of seq.children) {
    if (child.tag === 0x82) {
      entries.push({ type: 2, value: Buffer.from(child.value).toString("ascii") });
    } else if (child.tag === 0x87) {
      entries.push({ type: 7, ip: $formatIp(child.value) });
    }
  }
  return entries;
}
