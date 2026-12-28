import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { generateCerts } from "../index.js";
import { decodeOid, makeTestCa, makeTestCert, parseDer, readCertExtensions, requireExtension } from "./__helpers__.js";

describe("generateCerts preserves user files", () => {
  let tmpDir: string;

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writePair(keyPem: string, certPem: string) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-preserve-"));
    fs.writeFileSync(path.join(tmpDir, "key.pem"), keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(tmpDir, "cert.pem"), certPem);
    return tmpDir;
  }

  it("keeps a valid cert with SANs and no CN (mkcert style, issuer differs)", () => {
    const { certPem, keyPem } = makeTestCert({
      subject: { organizationName: "mkcert development certificate" },
    });
    const dir = writePair(keyPem, certPem);
    // Same key signs, with organizationName only (no CN).
    const result = generateCerts({ certsPath: dir });

    expect(result).toStrictEqual({ key: keyPem, cert: certPem });
    expect(fs.readFileSync(path.join(dir, "cert.pem"), "utf8")).toBe(certPem);
  });

  it("writes backups with mode 600", () => {
    if (process.platform === "win32") return;

    const expired = makeTestCert({
      subject: { commonName: "localhost" },
      notAfter: new Date(Date.now() - 60_000),
    });
    const dir = writePair(expired.keyPem, expired.certPem);

    generateCerts({ certsPath: dir });
    expect(fs.statSync(path.join(dir, "key.pem.bak")).mode & 0o777).toBe(0o600);
  });

  it("keeps a CA-issued cert", () => {
    const ca = makeTestCa();
    const { certPem, keyPem } = makeTestCert({
      subject: { organizationName: "leaf" },
      issuer: ca,
    });
    const dir = writePair(keyPem, certPem);

    expect(generateCerts({ certsPath: dir }).cert).toBe(certPem);
  });

  it("backs up invalid files before regenerating, without overwriting older backups", () => {
    const expired = makeTestCert({
      subject: { commonName: "localhost" },
      notAfter: new Date(Date.now() - 60_000),
    });
    const dir = writePair(expired.keyPem, expired.certPem);

    const first = generateCerts({ certsPath: dir });
    expect(first.cert).not.toBe(expired.certPem);
    expect(fs.readFileSync(path.join(dir, "cert.pem.bak"), "utf8")).toBe(expired.certPem);
    expect(fs.readFileSync(path.join(dir, "key.pem.bak"), "utf8")).toBe(expired.keyPem);

    fs.writeFileSync(path.join(dir, "cert.pem"), "corrupted");
    generateCerts({ certsPath: dir });
    expect(fs.readFileSync(path.join(dir, "cert.pem.bak"), "utf8")).toBe(expired.certPem);
    expect(fs.readFileSync(path.join(dir, "cert.pem.1.bak"), "utf8")).toBe("corrupted");
    expect(fs.readFileSync(path.join(dir, "key.pem.1.bak"), "utf8")).toBe(first.key);
  });

  it("backs up a lone key.pem before generating a pair", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-preserve-"));
    fs.writeFileSync(path.join(tmpDir, "key.pem"), "my-key", { mode: 0o600 });

    generateCerts({ certsPath: tmpDir });

    expect(fs.readFileSync(path.join(tmpDir, "key.pem.bak"), "utf8")).toBe("my-key");
    expect(fs.existsSync(path.join(tmpDir, "cert.pem.bak"))).toBe(false);
  });

  it("does not regenerate when the backup fails", () => {
    const expired = makeTestCert({
      subject: { commonName: "localhost" },
      notAfter: new Date(Date.now() - 60_000),
    });
    const dir = writePair(expired.keyPem, expired.certPem);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });

    expect(() => generateCerts({ certsPath: dir })).toThrow("disk full");
    expect(fs.readFileSync(path.join(dir, "cert.pem"), "utf8")).toBe(expired.certPem);
  });

  it("refuses to regenerate when all 100 backup names are taken, and overwrites none of them", () => {
    const expired = makeTestCert({
      subject: { commonName: "localhost" },
      notAfter: new Date(Date.now() - 60_000),
    });
    const dir = writePair(expired.keyPem, expired.certPem);
    const backupNames = Array.from({ length: 100 }, (_, i) => (i === 0 ? "key.pem.bak" : `key.pem.${i}.bak`));
    for (const name of backupNames) fs.writeFileSync(path.join(dir, name), name);

    expect(() => generateCerts({ certsPath: dir })).toThrow(
      new Error(`Error backing up ${path.join(dir, "key.pem")}: too many existing backups`),
    );
    expect(fs.readFileSync(path.join(dir, "key.pem"), "utf8")).toBe(expired.keyPem);
    expect(fs.readFileSync(path.join(dir, "cert.pem"), "utf8")).toBe(expired.certPem);
    expect(backupNames.map((name) => fs.readFileSync(path.join(dir, name), "utf8"))).toStrictEqual(backupNames);
    expect(fs.existsSync(path.join(dir, "key.pem.100.bak"))).toBe(false);
  });
});

describe("generated certificate", () => {
  let tmpDir: string;

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("is a leaf server certificate", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-ext-"));
    const { cert } = generateCerts({ certsPath: tmpDir });
    const x509 = new X509Certificate(cert);
    const extensions = readCertExtensions(x509.raw);

    expect(x509.ca).toBe(false);

    // Read extensions directly from DER: Deno's X509Certificate.keyUsage returns keyUsage names instead of EKU OIDs.
    const basicConstraints = requireExtension(extensions, "2.5.29.19");
    expect(basicConstraints.critical).toBe(true);
    expect(parseDer(basicConstraints.value).children).toStrictEqual([]);

    const keyUsage = requireExtension(extensions, "2.5.29.15");
    expect(keyUsage.critical).toBe(true);
    const keyUsageBits = parseDer(keyUsage.value);
    expect(keyUsageBits.tag).toBe(0x03);
    expect(keyUsageBits.value[0]).toBe(5);
    const usageFlags = keyUsageBits.value[1] ?? 0;
    expect((usageFlags & 0x80) !== 0).toBe(true);
    expect((usageFlags & 0x20) !== 0).toBe(true);
    expect((usageFlags & 0x04) !== 0).toBe(false);

    const extKeyUsage = requireExtension(extensions, "2.5.29.37");
    expect(extKeyUsage.critical).toBe(false);
    const ekuOids = parseDer(extKeyUsage.value).children.map((child) => decodeOid(child.value));
    expect(ekuOids).toStrictEqual(["1.3.6.1.5.5.7.3.1"]);
  });

  it("logs through the logger option only", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen-certs-log-"));
    const consoleLog = vi.spyOn(console, "log");
    const logger = vi.fn<(message: string) => void>();

    generateCerts({ certsPath: tmpDir });
    expect(consoleLog).not.toHaveBeenCalled();

    generateCerts({ certsPath: tmpDir, logger });
    expect(logger).toHaveBeenCalledWith("Found existing certificates for HTTPS.");
  });
});
