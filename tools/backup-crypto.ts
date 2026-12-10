#!/usr/bin/env bun
/**
 * At-rest backup encryption for OpsPilot (AES-256-GCM, authenticated).
 *
 * Used by tools/backup-db.sh (encrypt) and tools/restore-db.sh (decrypt). Implemented on
 * node:crypto via the Bun runtime, so it works in any standard environment that can run
 * this repository's Bun toolchain — no external crypto binaries are required.
 *
 * Key material comes from the environment (never from argv, so it cannot leak into
 * process listings or shell history):
 *   BACKUP_ENCRYPTION_KEY       inline secret: 64 hex chars or base64 of exactly 32 bytes
 *                               (used directly as the AES-256 key), otherwise a passphrase
 *                               (>= 8 chars) stretched with PBKDF2-SHA-256.
 *   BACKUP_ENCRYPTION_KEY_FILE  path to a file holding the same formats (trailing newlines
 *                               stripped), e.g. `openssl rand -base64 32 > backup.key`.
 * Exactly one of the two may be set; a missing, empty or unreadable key fails closed.
 *
 * Encrypted file format (binary):
 *   bytes 0..7    magic "OPSBKENC"
 *   byte  8       format version (1)
 *   byte  9       key derivation: 0 = raw 32-byte key, 1 = PBKDF2-SHA-256
 *   bytes 10..25  16-byte salt (all zeros when kdf = 0)
 *   bytes 26..37  12-byte GCM nonce
 *   bytes 38..    ciphertext || 16-byte GCM auth tag
 * The 38-byte header is the GCM additional authenticated data, so the magic, version, kdf,
 * salt and nonce are all tamper-evident. Decryption fails closed on a wrong key or any
 * modified byte.
 *
 * CLI:
 *   bun run tools/backup-crypto.ts check             resolve the key, exit 0/1
 *   bun run tools/backup-crypto.ts encrypt <in> <out>
 *   bun run tools/backup-crypto.ts decrypt <in> <out>
 */
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { chmod, open, readFile } from "node:fs/promises";

export const MAGIC = Buffer.from("OPSBKENC", "ascii");
export const FORMAT_VERSION = 1;
export const KDF_RAW = 0;
export const KDF_PBKDF2 = 1;
export const SALT_LENGTH = 16;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
export const HEADER_LENGTH = MAGIC.length + 1 + 1 + SALT_LENGTH + NONCE_LENGTH; // 38
export const PBKDF2_ITERATIONS = 600_000;
export const KEY_LENGTH = 32;

export class BackupKeyError extends Error {}
export class BackupCryptoError extends Error {}

export type KeyMaterial =
  | { kdf: typeof KDF_RAW; key: Buffer }
  | { kdf: typeof KDF_PBKDF2; passphrase: string };

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Normalizes a raw secret string into key material. 64-char hex or base64 that decodes to
 * exactly 32 bytes becomes the raw AES-256 key; anything else is a passphrase (PBKDF2).
 * Empty/whitespace-only or too-short secrets throw BackupKeyError (fail closed).
 */
export function keyMaterialFromSecret(secret: string): KeyMaterial {
  if (secret.trim() === "") {
    throw new BackupKeyError(
      "backup encryption key is empty (set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE)",
    );
  }
  if (HEX_64_RE.test(secret)) {
    const key = Buffer.from(secret, "hex");
    if (key.length === KEY_LENGTH) return { kdf: KDF_RAW, key };
  }
  if (BASE64_RE.test(secret)) {
    const key = Buffer.from(secret, "base64");
    if (key.length === KEY_LENGTH) return { kdf: KDF_RAW, key };
  }
  if (secret.length < 8) {
    throw new BackupKeyError(
      "backup encryption key is too short: use a 64-char hex key, base64 of 32 bytes, or a passphrase of at least 8 characters",
    );
  }
  return { kdf: KDF_PBKDF2, passphrase: secret };
}

/**
 * Resolves key material from the environment. Exactly one of BACKUP_ENCRYPTION_KEY /
 * BACKUP_ENCRYPTION_KEY_FILE may be set; a set-but-empty value or an unreadable key file
 * throws BackupKeyError. Never returns empty key material.
 */
export async function loadKeyMaterial(
  env: Record<string, string | undefined>,
): Promise<KeyMaterial> {
  const inline = env.BACKUP_ENCRYPTION_KEY;
  const keyFile = env.BACKUP_ENCRYPTION_KEY_FILE;
  if (inline !== undefined && keyFile !== undefined) {
    throw new BackupKeyError("set only one of BACKUP_ENCRYPTION_KEY and BACKUP_ENCRYPTION_KEY_FILE");
  }
  if (inline !== undefined) return keyMaterialFromSecret(inline);
  if (keyFile !== undefined) {
    if (keyFile.trim() === "") {
      throw new BackupKeyError("BACKUP_ENCRYPTION_KEY_FILE is empty");
    }
    let content: string;
    try {
      content = await readFile(keyFile, "utf8");
    } catch {
      throw new BackupKeyError(`cannot read BACKUP_ENCRYPTION_KEY_FILE: ${keyFile}`);
    }
    return keyMaterialFromSecret(content.replace(/[\r\n]+$/, ""));
  }
  throw new BackupKeyError(
    "no backup encryption key configured (set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE)",
  );
}

function deriveKey(material: KeyMaterial, salt: Buffer): Buffer {
  if (material.kdf === KDF_RAW) return material.key;
  return pbkdf2Sync(material.passphrase, salt, PBKDF2_ITERATIONS, KEY_LENGTH, "sha256");
}

/** Encrypts plaintext into the authenticated envelope format (random salt + nonce). */
export function encryptBytes(plain: Buffer, material: KeyMaterial): Buffer {
  const salt = material.kdf === KDF_PBKDF2 ? randomBytes(SALT_LENGTH) : Buffer.alloc(SALT_LENGTH);
  const nonce = randomBytes(NONCE_LENGTH);
  const header = Buffer.alloc(HEADER_LENGTH);
  MAGIC.copy(header, 0);
  header.writeUInt8(FORMAT_VERSION, MAGIC.length);
  header.writeUInt8(material.kdf, MAGIC.length + 1);
  salt.copy(header, MAGIC.length + 2);
  nonce.copy(header, MAGIC.length + 2 + SALT_LENGTH);

  const cipher = createCipheriv("aes-256-gcm", deriveKey(material, salt), nonce);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([header, ciphertext]);
}

/**
 * Decrypts an envelope produced by encryptBytes. Throws BackupCryptoError on any structural
 * problem, wrong key or tampered byte — GCM authentication fails closed.
 */
export function decryptBytes(encrypted: Buffer, material: KeyMaterial): Buffer {
  if (encrypted.length < HEADER_LENGTH + TAG_LENGTH) {
    throw new BackupCryptoError("encrypted backup is truncated (shorter than header + auth tag)");
  }
  const header = encrypted.subarray(0, HEADER_LENGTH);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupCryptoError("not an OpsPilot encrypted backup (bad magic)");
  }
  const version = header.readUInt8(MAGIC.length);
  if (version !== FORMAT_VERSION) {
    throw new BackupCryptoError(`unsupported encrypted backup format version ${version}`);
  }
  const kdf = header.readUInt8(MAGIC.length + 1);
  if (kdf !== KDF_RAW && kdf !== KDF_PBKDF2) {
    throw new BackupCryptoError(`unknown key derivation id ${kdf}`);
  }
  const salt = header.subarray(MAGIC.length + 2, MAGIC.length + 2 + SALT_LENGTH);
  const nonce = header.subarray(MAGIC.length + 2 + SALT_LENGTH, HEADER_LENGTH);
  const ciphertext = encrypted.subarray(HEADER_LENGTH, encrypted.length - TAG_LENGTH);
  const tag = encrypted.subarray(encrypted.length - TAG_LENGTH);

  const decipher = createDecipheriv("aes-256-gcm", deriveKey(material, salt), nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupCryptoError("decryption failed: wrong key or tampered ciphertext");
  }
}

/** Encrypts a file, writing the output with mode 0600 (also enforced on existing files). */
export async function encryptFile(src: string, dst: string, material: KeyMaterial): Promise<void> {
  const encrypted = encryptBytes(await readFile(src), material);
  const fh = await open(dst, "w", 0o600);
  try {
    await fh.writeFile(encrypted);
  } finally {
    await fh.close();
  }
  await chmod(dst, 0o600);
}

/** Decrypts a file into dst, written with mode 0600 (also enforced on existing files). */
export async function decryptFile(src: string, dst: string, material: KeyMaterial): Promise<void> {
  const plain = decryptBytes(await readFile(src), material);
  const fh = await open(dst, "w", 0o600);
  try {
    await fh.writeFile(plain);
  } finally {
    await fh.close();
  }
  await chmod(dst, 0o600);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "check") {
    const material = await loadKeyMaterial(process.env);
    console.log(
      material.kdf === KDF_RAW
        ? "backup encryption key ok (raw 32-byte key, AES-256-GCM)"
        : `backup encryption key ok (passphrase, PBKDF2-SHA-256 ${PBKDF2_ITERATIONS} iterations, AES-256-GCM)`,
    );
    return;
  }
  if (command === "encrypt" && rest.length === 2) {
    await encryptFile(rest[0], rest[1], await loadKeyMaterial(process.env));
    return;
  }
  if (command === "decrypt" && rest.length === 2) {
    await decryptFile(rest[0], rest[1], await loadKeyMaterial(process.env));
    return;
  }
  console.error("usage: backup-crypto.ts check | encrypt <in> <out> | decrypt <in> <out>");
  process.exit(2);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof BackupKeyError || error instanceof BackupCryptoError) {
      console.error(`error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}
