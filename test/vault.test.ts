import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  hashSecret,
  loadEncryptedVault,
  loadLocalConfig,
  saveEncryptedVault,
  saveLocalConfig,
  verifySecretHash,
  type VaultPayload,
} from '../src/security/vault.ts';

describe('Encrypted Vault (AES-256-GCM + scrypt)', () => {
  let workDir = '';

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'mei-vault-test-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const samplePayload = (): VaultPayload => ({
    aiProvider: 'local',
    localLlmUrl: 'http://127.0.0.1:11434/v1',
    localLlmModel: 'qwen2.5:1.5b',
    geminiApiKey: 'AIzaSyFakeTestKeyForUnitTests123456789',
    geminiModel: 'gemini-helium',
    whatsappPairingPhone: '5491122334455',
    adminNumbers: ['5491100001111'],
    chatPasswordHash: hashSecret('chat-pass-123'),
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  });

  it('saves and loads password-free local config with strict 0600 permissions', () => {
    const configPath = join(workDir, 'config.json');
    const payload = samplePayload();

    saveLocalConfig(configPath, payload);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.deepEqual(loadLocalConfig(configPath), payload);
  });

  it('encrypts and decrypts vault payload without storing plaintext API key', () => {
    const vaultPath = join(workDir, 'vault.enc.json');
    const payload = samplePayload();

    saveEncryptedVault(vaultPath, 'SuperMasterPass!2026', payload);

    const rawOnDisk = readFileSync(vaultPath, 'utf8');
    assert.ok(payload.geminiApiKey);
    assert.equal(rawOnDisk.includes(payload.geminiApiKey), false);
    assert.equal(statSync(vaultPath).mode & 0o777, 0o600);

    const loaded = loadEncryptedVault(vaultPath, 'SuperMasterPass!2026');
    assert.deepEqual(loaded, payload);
  });

  it('rejects wrong master password', () => {
    const vaultPath = join(workDir, 'vault.enc.json');
    saveEncryptedVault(vaultPath, 'CorrectMasterPass!2026', samplePayload());

    assert.throws(() => loadEncryptedVault(vaultPath, 'WrongMasterPass!2026'), /Invalid master password/);
  });

  it('detects tampered ciphertext (GCM integrity check)', () => {
    const vaultPath = join(workDir, 'vault.enc.json');
    saveEncryptedVault(vaultPath, 'CorrectMasterPass!2026', samplePayload());

    const envelope = JSON.parse(readFileSync(vaultPath, 'utf8')) as { ciphertext: string };
    const bytes = Buffer.from(envelope.ciphertext, 'base64');
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    envelope.ciphertext = bytes.toString('base64');
    writeFileSync(vaultPath, JSON.stringify(envelope), 'utf8');

    assert.throws(() => loadEncryptedVault(vaultPath, 'CorrectMasterPass!2026'));
  });

  it('rejects weak master passwords (<8 chars)', () => {
    const vaultPath = join(workDir, 'vault.enc.json');
    assert.throws(() => saveEncryptedVault(vaultPath, 'short', samplePayload()));
  });

  it('verifies scrypt secret hashes safely', () => {
    const record = hashSecret('mi-clave-secreta');
    assert.equal(verifySecretHash('mi-clave-secreta', record), true);
    assert.equal(verifySecretHash('otra-clave', record), false);
  });
});
