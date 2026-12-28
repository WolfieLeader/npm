import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { generateCerts } from "../index.js";
import { makeTestCert, ONE_YEAR_MS, readCertExtensions, readCertSerial, readSanEntries } from "./__helpers__.js";

const OPTS = {} as const;

describe("generateCerts", () => {
  let tmpDir: string;

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeTmpDir() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-"));
    return tmpDir;
  }

  it("generates valid PEM key and cert files", () => {
    const certsPath = makeTmpDir();
    const result = generateCerts({ certsPath, ...OPTS });

    expect(result.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(result.cert).toContain("-----BEGIN CERTIFICATE-----");
    expect(fs.existsSync(path.join(certsPath, "key.pem"))).toBe(true);
    expect(fs.existsSync(path.join(certsPath, "cert.pem"))).toBe(true);
  });

  it("generated cert has correct subject and SANs", () => {
    const certsPath = makeTmpDir();
    const { cert: certPem } = generateCerts({ certsPath, ...OPTS });

    const cert = new crypto.X509Certificate(certPem);
    expect(cert.subject).toBe("CN=localhost");
    expect(cert.checkHost("localhost", { subject: "never" })).toBe("localhost");
    expect(cert.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(cert.checkIP("::1")).toBe("::1");

    const sanExt = readCertExtensions(cert.raw).get("2.5.29.17");
    expect(sanExt?.critical).toBe(false);
    const altNames = sanExt === undefined ? [] : readSanEntries(sanExt.value);
    expect(altNames).toStrictEqual([
      { type: 2, value: "localhost" },
      { type: 7, ip: "127.0.0.1" },
      { type: 7, ip: "::1" },
    ]);
  });

  it("generated cert has 1-year validity", () => {
    const certsPath = makeTmpDir();
    const { cert: certPem } = generateCerts({ certsPath, ...OPTS });

    const cert = new crypto.X509Certificate(certPem);
    const diff = Date.parse(cert.validTo) - Date.parse(cert.validFrom);

    expect(diff).toBeGreaterThanOrEqual(ONE_YEAR_MS - 5000);
    expect(diff).toBeLessThanOrEqual(ONE_YEAR_MS + 5000);
  });

  it("generated key has restricted file permissions", () => {
    if (process.platform === "win32") return;
    const certsPath = makeTmpDir();
    generateCerts({ certsPath, ...OPTS });

    const stat = fs.statSync(path.join(certsPath, "key.pem"));
    const mode = stat.mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("reuses existing valid certs without regeneration", () => {
    const certsPath = makeTmpDir();
    const first = generateCerts({ certsPath, ...OPTS });

    const keyMtime = fs.statSync(path.join(certsPath, "key.pem")).mtimeMs;
    const certMtime = fs.statSync(path.join(certsPath, "cert.pem")).mtimeMs;

    const second = generateCerts({ certsPath, ...OPTS });

    expect(second.key).toBe(first.key);
    expect(second.cert).toBe(first.cert);
    expect(fs.statSync(path.join(certsPath, "key.pem")).mtimeMs).toBe(keyMtime);
    expect(fs.statSync(path.join(certsPath, "cert.pem")).mtimeMs).toBe(certMtime);
  });

  it("regenerates expired certs", () => {
    const certsPath = makeTmpDir();

    const expired = makeTestCert({
      serial: Uint8Array.of(0x01),
      notBefore: new Date(Date.now() - 2 * ONE_YEAR_MS),
      notAfter: new Date(Date.now() - ONE_YEAR_MS),
      sans: false,
    });

    fs.writeFileSync(path.join(certsPath, "key.pem"), expired.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), expired.certPem);

    const result = generateCerts({ certsPath, ...OPTS });
    const newCert = new crypto.X509Certificate(result.cert);

    expect(Date.parse(newCert.validTo)).toBeGreaterThan(Date.now());
  });

  it("creates certsPath directory if it does not exist", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-"));
    const nested = path.join(tmpDir, "deep", "nested", "certs");

    const result = generateCerts({ certsPath: nested, ...OPTS });

    expect(result.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(fs.existsSync(path.join(nested, "cert.pem"))).toBe(true);
  });

  it("throws when certsPath is relative", () => {
    expect(() => generateCerts({ certsPath: "./relative-certs", ...OPTS })).toThrow("must be an absolute path");
  });

  it("regenerates when cert files are corrupted", () => {
    const certsPath = makeTmpDir();

    fs.writeFileSync(path.join(certsPath, "key.pem"), "not-a-pem", { mode: 0o600 });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), "not-a-pem");

    const result = generateCerts({ certsPath, ...OPTS });
    expect(result.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(result.cert).toContain("-----BEGIN CERTIFICATE-----");
  });

  it("regenerates when only cert is corrupted but key is valid", () => {
    const certsPath = makeTmpDir();

    // Generate valid certs first, then corrupt only the cert
    const first = generateCerts({ certsPath, ...OPTS });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), "corrupted-cert-data");

    const second = generateCerts({ certsPath, ...OPTS });
    expect(second.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(second.cert).toContain("-----BEGIN CERTIFICATE-----");
    expect(second.cert).not.toBe(first.cert);
  });

  it("evicts stale lock from dead process and succeeds", () => {
    const certsPath = makeTmpDir();
    const lockPath = path.join(certsPath, ".generate-certs.lock");

    // Create a stale lock with a non-existent PID
    fs.writeFileSync(lockPath, "999999999", { flag: "wx" });

    const result = generateCerts({ certsPath, ...OPTS });
    expect(result.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(result.cert).toContain("-----BEGIN CERTIFICATE-----");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("cleans up lock file after successful generation", () => {
    const certsPath = makeTmpDir();
    const lockPath = path.join(certsPath, ".generate-certs.lock");

    generateCerts({ certsPath, ...OPTS });

    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("cleans up lock file even on generation error", () => {
    const certsPath = makeTmpDir();

    // Make a read-only subdirectory to trigger a generation error
    const readOnlyDir = path.join(certsPath, "sub", "readonly");
    fs.mkdirSync(readOnlyDir, { recursive: true });
    fs.chmodSync(readOnlyDir, 0o444);

    try {
      generateCerts({ certsPath: readOnlyDir, ...OPTS });
    } catch {
      // Expected for most users. Root can still write here, so the outcome is not asserted.
    }

    expect(fs.existsSync(path.join(readOnlyDir, ".generate-certs.lock"))).toBe(false);

    fs.chmodSync(readOnlyDir, 0o755);
  });

  it("key and cert are cryptographically paired", () => {
    const certsPath = makeTmpDir();
    const { key: keyPem, cert: certPem } = generateCerts({ certsPath, ...OPTS });

    const data = Buffer.from("test-payload");
    const signature = crypto.sign("sha256", data, keyPem);
    const certObj = new crypto.X509Certificate(certPem);
    const valid = crypto.verify("sha256", data, certObj.publicKey, signature);

    expect(valid).toBe(true);
  });

  it("fixes insecure key.pem permissions instead of regenerating", () => {
    if (process.platform === "win32") return;

    const certsPath = makeTmpDir();
    const first = generateCerts({ certsPath, ...OPTS });

    fs.chmodSync(path.join(certsPath, "key.pem"), 0o644);

    const second = generateCerts({ certsPath, ...OPTS });

    expect(second.key).toBe(first.key);
    expect(second.cert).toBe(first.cert);
    expect(fs.statSync(path.join(certsPath, "key.pem")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(certsPath).filter((f) => f.endsWith(".bak"))).toStrictEqual([]);
  });

  it("regenerates when key and cert are mismatched", () => {
    const certsPath = makeTmpDir();
    const first = generateCerts({ certsPath, ...OPTS });

    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    fs.writeFileSync(path.join(certsPath, "key.pem"), privateKey);
    fs.chmodSync(path.join(certsPath, "key.pem"), 0o600);

    const second = generateCerts({ certsPath, ...OPTS });

    expect(second.key).not.toBe(first.key);
    expect(second.cert).not.toBe(first.cert);
  });

  it("regenerates when cert is not yet valid", () => {
    const certsPath = makeTmpDir();

    const future = makeTestCert({
      serial: Uint8Array.of(0x02),
      notBefore: new Date(Date.now() + 10 * 60 * 1000),
      notAfter: new Date(Date.now() + ONE_YEAR_MS),
    });

    fs.writeFileSync(path.join(certsPath, "key.pem"), future.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), future.certPem);

    const result = generateCerts({ certsPath, ...OPTS });
    const cert = new crypto.X509Certificate(result.cert);
    expect(Date.parse(cert.validFrom)).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000);
  });

  it("keeps a valid cert whose CN is not localhost", () => {
    const certsPath = makeTmpDir();

    const custom = makeTestCert({
      serial: Uint8Array.of(0x03),
      subject: { commonName: "example.com" },
    });

    fs.writeFileSync(path.join(certsPath, "key.pem"), custom.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), custom.certPem);

    const result = generateCerts({ certsPath, ...OPTS });
    expect(result.cert).toBe(custom.certPem);
  });

  it("regenerates when SANs are missing", () => {
    const certsPath = makeTmpDir();

    const missingIps = makeTestCert({
      serial: Uint8Array.of(0x04),
      sans: { dns: ["localhost"] },
    });

    fs.writeFileSync(path.join(certsPath, "key.pem"), missingIps.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), missingIps.certPem);

    const result = generateCerts({ certsPath, ...OPTS });
    const newCert = new crypto.X509Certificate(result.cert);

    expect(newCert.checkHost("localhost", { subject: "never" })).toBe("localhost");
    expect(newCert.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(newCert.checkIP("::1")).toBe("::1");
  });

  it("regenerates when key size is too weak", () => {
    const certsPath = makeTmpDir();

    const weak = makeTestCert({
      modulusLength: 1024,
      serial: Uint8Array.of(0x05),
    });

    fs.writeFileSync(path.join(certsPath, "key.pem"), weak.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(certsPath, "cert.pem"), weak.certPem);

    const result = generateCerts({ certsPath, ...OPTS });
    const newCert = new crypto.X509Certificate(result.cert);
    expect(newCert.publicKey.asymmetricKeyType).toBe("rsa");
    expect(newCert.publicKey.asymmetricKeyDetails?.modulusLength).toBeGreaterThanOrEqual(2048);
  });

  it("generates a positive non-zero serial number", () => {
    const certsPath = makeTmpDir();
    const { cert: certPem } = generateCerts({ certsPath, ...OPTS });
    const cert = new crypto.X509Certificate(certPem);

    expect(cert.serialNumber).toMatch(/^[0-9a-f]+$/i);
    expect(cert.serialNumber).not.toMatch(/^0+$/);
    const serialBytes = readCertSerial(cert.raw);
    expect(serialBytes.some((byte) => byte !== 0)).toBe(true);
    expect(((serialBytes[0] ?? 0) & 0x80) === 0).toBe(true);
  });

  it("evicts lock file with garbage (non-numeric) content via stale timeout", () => {
    const certsPath = makeTmpDir();
    const lockPath = path.join(certsPath, ".generate-certs.lock");

    fs.writeFileSync(lockPath, "not-a-pid", { flag: "wx" });
    const pastTime = Date.now() - 120_000;
    fs.utimesSync(lockPath, new Date(pastTime), new Date(pastTime));

    const result = generateCerts({ certsPath, ...OPTS });
    expect(result.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("evicts lock held by current PID once stale timeout exceeded", () => {
    const certsPath = makeTmpDir();
    const lockPath = path.join(certsPath, ".generate-certs.lock");

    fs.writeFileSync(lockPath, `${process.pid}`, { flag: "wx" });
    const pastTime = Date.now() - 120_000;
    fs.utimesSync(lockPath, new Date(pastTime), new Date(pastTime));

    const result = generateCerts({ certsPath, ...OPTS });
    expect(result.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("handles certsPath that is a file instead of a directory", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-"));
    const filePath = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(filePath, "content");

    expect(() => generateCerts({ certsPath: filePath, ...OPTS })).toThrow(/EEXIST|ENOTDIR/);
  });
});
