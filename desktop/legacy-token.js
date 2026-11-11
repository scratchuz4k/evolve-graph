// Tokens saved under the app's old name (git-graph). Electron's safeStorage encrypts with a key
// kept in the app data folder's "Local State" file, so after the rename (new app data folder,
// new key) the copied tokens can't be decrypted. This reads them with the old folder's key once,
// so they can be encrypted again with the new one. Main process only, Windows only.
const crypto = require('crypto');
const fs = require('fs');
const { spawnSync } = require('child_process');

/** The AES key in a "Local State" file's os_crypt.encrypted_key ("DPAPI" + DPAPI-protected bytes). */
function localStateKey(localStateText, unprotect) {
  const enc = JSON.parse(localStateText).os_crypt.encrypted_key;
  const raw = Buffer.from(enc, 'base64');
  if (raw.subarray(0, 5).toString('latin1') !== 'DPAPI') throw new Error('Unknown key format.');
  const key = unprotect(raw.subarray(5));
  if (!key || key.length !== 32) throw new Error('Could not unprotect the key.');
  return key;
}

/** Decrypt a safeStorage value (base64 of "v10" + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag). */
function decryptV10(key, tokenB64) {
  const buf = Buffer.from(tokenB64, 'base64');
  if (buf.subarray(0, 3).toString('latin1') !== 'v10' || buf.length < 3 + 12 + 16) throw new Error('Unknown token format.');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(3, 15));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(15, buf.length - 16)), d.final()]).toString('utf8');
}

/** Windows DPAPI (current user) through PowerShell: bytes in, bytes out, nothing on a command line. */
function dpapiUnprotect(bytes) {
  const script = 'Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); '
    + "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser'))";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { input: bytes.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (r.status !== 0) throw new Error((r.stderr || 'DPAPI failed').trim());
  return Buffer.from(r.stdout.trim(), 'base64');
}

/**
 * A function that decrypts tokens saved with the "Local State" at `localStatePath`, or null when
 * that file is missing or its key can't be read. The key is read once.
 */
function legacyDecryptor(localStatePath, unprotect = dpapiUnprotect) {
  let key;
  try { key = localStateKey(fs.readFileSync(localStatePath, 'utf8'), unprotect); } catch { return null; }
  return tokenB64 => { try { return decryptV10(key, tokenB64); } catch { return null; } };
}

module.exports = { localStateKey, decryptV10, dpapiUnprotect, legacyDecryptor };
