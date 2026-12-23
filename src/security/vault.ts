import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { z } from 'zod';
import { SecurityError, ValidationError } from '../utils/errors.ts';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const IV_LEN = 12;
const SALT_LEN = 32;

const VaultEnvelopeSchema = z.object({
  version: z.literal(1),
  kdf: z.literal('scrypt'),
  kdfParams: z.object({
    N: z.number().int().positive(),
    r: z.number().int().positive(),
    p: z.number().int().positive(),
  }),
  salt: z.string().min(16),
  iv: z.string().min(12),
  tag: z.string().min(16),
  ciphertext: z.string().min(16),
});

const ScryptHashSchema = z.object({
  salt: z.string().min(16),
  hash: z.string().min(32),
});

export const VaultPayloadSchema = z.object({
  // Legacy optional fields kept so existing runtime/data/config.json files load seamlessly
  aiProvider: z.enum(['local', 'gemini', 'gemini_web']).optional(),
  localLlmUrl: z.string().trim().max(256).optional(),
  localLlmModel: z.string().trim().max(120).optional(),
  geminiApiKey: z.string().trim().max(256).optional(),
  geminiModel: z.string().trim().max(80).optional(),
  whatsappPairingPhone: z.string().regex(/^\d{8,15}$/).optional(),
  adminNumbers: z.array(z.string().regex(/^\d{8,15}$/)).default([]),
  chatPasswordHash: ScryptHashSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type VaultPayload = z.infer<typeof VaultPayloadSchema>;
export type ScryptHashRecord = z.infer<typeof ScryptHashSchema>;

export function localConfigExists(configPath: string): boolean {
  return existsSync(configPath);
}

/**
 * Saves local bot configuration without requiring a startup passphrase prompt.
 * File permissions are locked to owner-only (0600) inside runtime/data (0700).
 */
export function saveLocalConfig(configPath: string, payload: VaultPayload): void {
  const validated = VaultPayloadSchema.parse(payload);
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const tempPath = `${configPath}.tmp.${randomBytes(6).toString('hex')}`;
  writeFileSync(tempPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, configPath);
  chmodSync(configPath, 0o600);
}

export function loadLocalConfig(configPath: string): VaultPayload {
  if (!existsSync(configPath)) {
    throw new SecurityError('CONFIG_MISSING', `Local config not found at ${configPath}`);
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    return VaultPayloadSchema.parse(raw);
  } catch {
    throw new SecurityError(
      'CONFIG_CORRUPT',
      'Local config file is malformed',
      '❌ Archivo de configuración local corrupto.',
    );
  }
}

export function hashSecret(secret: string): ScryptHashRecord {
  const salt = randomBytes(SALT_LEN);
  const derived = scryptSync(secret, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return {
    salt: salt.toString('base64'),
    hash: derived.toString('base64'),
  };
}

export function verifySecretHash(candidate: string, record: ScryptHashRecord): boolean {
  const salt = Buffer.from(record.salt, 'base64');
  const expected = Buffer.from(record.hash, 'base64');
  const actual = scryptSync(candidate, salt, expected.length, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export function validateMasterPasswordStrength(password: string): void {
  if (password.length < 8) {
    throw new ValidationError(
      'Master password too short',
      'La clave maestra debe tener al menos 8 caracteres.',
    );
  }
  if (password.length > 256) {
    throw new ValidationError(
      'Master password too long',
      'La clave maestra no puede superar 256 caracteres.',
    );
  }
}

export function vaultExists(vaultPath: string): boolean {
  return existsSync(vaultPath);
}

export function saveEncryptedVault(
  vaultPath: string,
  masterPassword: string,
  payload: VaultPayload,
): void {
  validateMasterPasswordStrength(masterPassword);
  const validatedPayload = VaultPayloadSchema.parse(payload);

  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = scryptSync(masterPassword, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('mei-bot-vault-v1', 'utf8'));

  const plaintext = Buffer.from(JSON.stringify(validatedPayload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Scrub derived key & plaintext buffer from memory
  key.fill(0);
  plaintext.fill(0);

  const envelope = {
    version: 1 as const,
    kdf: 'scrypt' as const,
    kdfParams: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };

  mkdirSync(dirname(vaultPath), { recursive: true, mode: 0o700 });
  const tempPath = `${vaultPath}.tmp.${randomBytes(6).toString('hex')}`;
  writeFileSync(tempPath, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, vaultPath);
  chmodSync(vaultPath, 0o600);
}

export function loadEncryptedVault(vaultPath: string, masterPassword: string): VaultPayload {
  if (!existsSync(vaultPath)) {
    throw new SecurityError('VAULT_MISSING', `Vault not found at ${vaultPath}`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(vaultPath, 'utf8'));
  } catch {
    throw new SecurityError('VAULT_CORRUPT', 'Vault JSON is malformed or unreadable');
  }

  const envelope = VaultEnvelopeSchema.parse(rawJson);
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  const key = scryptSync(masterPassword, salt, KEY_LEN, {
    N: envelope.kdfParams.N,
    r: envelope.kdfParams.r,
    p: envelope.kdfParams.p,
  });

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from('mei-bot-vault-v1', 'utf8'));
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const text = decrypted.toString('utf8');
    decrypted.fill(0);

    return VaultPayloadSchema.parse(JSON.parse(text));
  } catch {
    throw new SecurityError(
      'VAULT_AUTH_FAILED',
      'Invalid master password or tampered vault file',
      '❌ Clave maestra incorrecta o archivo de bóveda alterado.',
    );
  } finally {
    key.fill(0);
  }
}
