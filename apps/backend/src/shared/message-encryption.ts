import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Queryable } from './db.js';

const VERSION = 1;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const HEADER_LENGTH = 1 + NONCE_LENGTH + TAG_LENGTH;

function messageKey(): Buffer {
  const config = process.env.MESSAGE_ENCRYPTION_KEY;
  if (!config || !/^[0-9a-f]{64}$/i.test(config)) {
    throw new Error('MESSAGE_ENCRYPTION_KEY doit contenir 64 caractères hexadécimaux.');
  }
  return Buffer.from(config, 'hex');
}

/** Format stocké en base : version, nonce, tag GCM, texte chiffré. */
export function encryptMessageText(text: string, messageId: string): Buffer {
  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', messageKey(), nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(Buffer.from(messageId, 'ascii'));
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.of(VERSION), nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptMessageText(encrypted: Buffer, messageId: string): string {
  if (encrypted.length <= HEADER_LENGTH || encrypted[0] !== VERSION) {
    throw new Error('Format de message chiffré invalide.');
  }

  const nonce = encrypted.subarray(1, 1 + NONCE_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', messageKey(), nonce, { authTagLength: TAG_LENGTH });
  decipher.setAAD(Buffer.from(messageId, 'ascii'));
  decipher.setAuthTag(encrypted.subarray(1 + NONCE_LENGTH, HEADER_LENGTH));
  return Buffer.concat([decipher.update(encrypted.subarray(HEADER_LENGTH)), decipher.final()]).toString('utf8');
}

/** Détecte une erreur de configuration avant toute écriture, même si la table est vide. */
export function messageKeyFingerprint(): string {
  return createHmac('sha256', messageKey()).update('senzio:messages:v1').digest('hex');
}

export async function verifyMessageEncryptionKey(db: Queryable): Promise<void> {
  const fingerprint = messageKeyFingerprint();
  const { rows } = await db.query<{ empreinte_cle: string }>('SELECT empreinte_cle FROM chiffrement_messages');
  if (rows[0]?.empreinte_cle !== fingerprint) {
    throw new Error('MESSAGE_ENCRYPTION_KEY ne correspond pas à la clé utilisée pour cette base.');
  }
}
