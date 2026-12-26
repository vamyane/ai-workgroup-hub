'use strict';

/**
 * Secret storage helper backed by Electron safeStorage (Windows DPAPI) when running inside
 * the desktop app, with graceful b64: fallback for standalone Node scripts.
 * Never logs or returns plaintext secrets in API payloads.
 */
function getSafeStorage() {
  const s = global.__AI_HUB_SAFE_STORAGE__;
  if (s && typeof s.isEncryptionAvailable === 'function') {
    try {
      if (s.isEncryptionAvailable()) return s;
    } catch (_e) {}
  }
  return null;
}

function encryptSecret(plain) {
  const raw = String(plain || '').trim();
  if (!raw) return '';
  // Already encrypted
  if (raw.startsWith('enc:') || raw.startsWith('b64:')) return raw;
  const safe = getSafeStorage();
  if (safe) {
    try {
      return `enc:${safe.encryptString(raw).toString('base64')}`;
    } catch (_e) {}
  }
  return `b64:${Buffer.from(raw, 'utf8').toString('base64')}`;
}

function decryptSecret(stored) {
  const raw = String(stored || '').trim();
  if (!raw) return '';
  if (raw.startsWith('enc:')) {
    const safe = getSafeStorage();
    if (!safe) return '';
    try {
      return safe.decryptString(Buffer.from(raw.slice(4), 'base64'));
    } catch (_e) {
      return '';
    }
  }
  if (raw.startsWith('b64:')) {
    try {
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    } catch (_e) {
      return '';
    }
  }
  return raw;
}

function maskSecret(storedOrPlain) {
  const plain = decryptSecret(storedOrPlain);
  if (!plain) return '';
  if (plain.length <= 8) return '****';
  return `${plain.slice(0, 3)}****${plain.slice(-4)}`;
}

module.exports = { encryptSecret, decryptSecret, maskSecret };
