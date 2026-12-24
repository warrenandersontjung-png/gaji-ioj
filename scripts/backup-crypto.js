import { constants, createCipheriv, createDecipheriv, createPublicKey, privateDecrypt,
  publicEncrypt, randomBytes } from 'node:crypto';
import fs from 'node:fs';

export const formatVersion = 1;
export const algorithm = 'RSA-OAEP-SHA256+AES-256-GCM';
const magic = Buffer.from('FSC1');
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };

export class RecipientError extends Error {}

export function readRecipient(file) {
  try {
    if (!file || !fs.statSync(file).isFile()) throw new Error();
    const pem = fs.readFileSync(file, 'utf8').trim();
    // createPublicKey alone would also accept private keys.
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(pem)) throw new Error();
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'rsa' || !(key.asymmetricKeyDetails.modulusLength >= 2048)) throw new Error();
    return key;
  } catch {
    throw new RecipientError('Provide --recipient with a readable RSA public key (SPKI PEM, at least 2048 bits). Private keys are refused.');
  }
}

// FSC1 fixes the algorithm suite. AAD = magic | wrapped length (u16 BE) | wrapped key | 12-byte IV.
// The encrypted payload follows, ending in a 16-byte GCM tag.
function open(bytes, unwrap) {
  try {
    const end = 6 + bytes.readUInt16BE(4);
    if (!bytes.subarray(0, 4).equals(magic) || end < 262 || bytes.length < end + 28) throw new Error();
    const key = unwrap(bytes.subarray(6, end));
    try {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(end, end + 12), { authTagLength: 16 });
      cipher.setAAD(bytes.subarray(0, end + 12));
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(end + 12, -16)), cipher.final()]);
    } finally {
      key.fill(0);
    }
  } catch {
    throw new Error('Archive authentication failed.');
  }
}

export function decryptArchive(bytes, privateKey) {
  return open(bytes, wrapped => privateDecrypt({ ...oaep, key: privateKey }, wrapped));
}

// Synchronous callback lets publication authenticate disk bytes without a private key.
export function encryptArchive(plaintext, recipient, publish = bytes => bytes) {
  const key = randomBytes(32);
  try {
    const wrapped = publicEncrypt({ ...oaep, key: recipient }, key);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(wrapped.length);
    const iv = randomBytes(12);
    const header = Buffer.concat([magic, length, wrapped, iv]);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    const bytes = Buffer.concat([header, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return publish(bytes, disk => {
      const verified = open(disk, () => Buffer.from(key));
      try {
        if (!verified.equals(plaintext)) throw new Error('Archive verification failed.');
      } finally {
        verified.fill(0);
      }
    });
  } finally {
    key.fill(0);
  }
}
