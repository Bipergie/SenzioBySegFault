import { randomUUID } from 'node:crypto';
import { fileTypeFromBuffer } from 'file-type';
import { canPost, getContactIds, getConversationAccess, getVisibleMessage } from '../rooms/index.js';
import type { Queryable } from '../../shared/index.js';
import type { FileStorage } from './storage.js';

const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export type FileUsage = 'avatar' | 'piece_jointe';

type FileErrorCode = 'invalid_file' | 'not_found' | 'conversation_archived' |
  'file_too_large' | 'unsupported_file_type' | 'storage_unavailable';

export class FileError extends Error {
  constructor(readonly code: FileErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
  }
}

interface UploadInput {
  usage: FileUsage;
  conversationId: string | null;
  filename: string;
  declaredType: string;
  bytes: Buffer;
}

function disposition(filename: string, usage: FileUsage) {
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `${usage === 'avatar' ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`;
}

export async function uploadFile(
  db: Queryable,
  storage: FileStorage,
  userId: string,
  input: UploadInput,
  logError: (err: unknown) => void,
) {
  if (input.usage === 'piece_jointe') {
    if (!input.conversationId) throw new FileError('invalid_file', 'Une conversation est requise.');
    const access = await getConversationAccess(db, userId, input.conversationId);
    if (!access) throw new FileError('not_found', 'Conversation introuvable.');
    if (!canPost(access)) throw new FileError('conversation_archived', 'Conversation archivée : envoi impossible.');
  }

  const size = input.bytes.length;
  const maxBytes = input.usage === 'avatar' ? AVATAR_MAX_BYTES : MAX_FILE_BYTES;
  if (size > maxBytes) throw new FileError('file_too_large', 'Le fichier dépasse la taille maximale.');
  if (!size) throw new FileError('invalid_file', 'Le fichier est vide.');

  const type = (await fileTypeFromBuffer(input.bytes).catch(() => undefined))?.mime;
  if (!type || !(IMAGE_TYPES.has(type) || (input.usage === 'piece_jointe' && type === 'application/pdf')) ||
      (input.declaredType !== 'application/octet-stream' && input.declaredType !== type)) {
    throw new FileError('unsupported_file_type', 'Type de fichier non pris en charge.');
  }

  const id = randomUUID();
  const key = `fichiers/${id}`;
  // La ligne en attente garde une trace de l'objet même si la confirmation du stockage échoue.
  await db.query(
    `INSERT INTO fichiers (id, televerse_par_id, conversation_id, usage, cle_objet, nom_original, type_mime, taille_octets)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, userId, input.conversationId, input.usage, key, input.filename, type, size],
  );
  try {
    try {
      await storage.put(key, { bytes: input.bytes, contentType: type, disposition: disposition(input.filename, input.usage) });
    } catch (err) {
      throw new FileError('storage_unavailable', 'Le stockage de fichiers est indisponible.', err);
    }
    const updated = await db.query(
      `UPDATE fichiers
          SET etat = 'valide', televerse_le = now(), valide_le = now()
        WHERE id = $1 AND etat = 'en_attente'`,
      [id],
    );
    if (updated.rowCount !== 1) throw new Error('Téléversement en attente introuvable.');
  } catch (err) {
    try {
      // Si la validation a été commitée malgré une erreur réseau, ne pas effacer l'objet valide.
      const refused = await db.query(
        "UPDATE fichiers SET etat = 'refuse' WHERE id = $1 AND etat = 'en_attente'",
        [id],
      );
      if (refused.rowCount) await storage.remove(key);
    } catch (cleanupErr) {
      logError(cleanupErr);
    }
    throw err;
  }

  return {
    id, usage: input.usage, etat: 'valide', nom_original: input.filename, type_mime: type, taille_octets: size,
  };
}

export async function downloadFile(db: Queryable, storage: FileStorage, userId: string, id: string) {
  const { rows } = await db.query<{ cle_objet: string; message_id: string | null; usage: FileUsage; avatar_owner: string | null }>(
    `SELECT f.cle_objet, f.message_id, f.usage,
            (SELECT u.id FROM utilisateurs u WHERE u.id = f.televerse_par_id AND u.avatar_fichier_id = f.id
              AND u.etat_compte = 'actif') AS avatar_owner
       FROM fichiers f
      WHERE f.id = $1 AND f.etat = 'valide'`,
    [id],
  );
  const file = rows[0];
  const message = file?.message_id ? await getVisibleMessage(db, userId, file.message_id) : null;
  const avatarAllowed = file?.avatar_owner && (file.avatar_owner === userId.toLowerCase() ||
    (await getContactIds(db, userId)).includes(file.avatar_owner));
  if (!file || !(file.usage === 'avatar' ? avatarAllowed : message && !message.retracted)) {
    throw new FileError('not_found', 'Fichier introuvable.');
  }
  try {
    return await storage.sign(file.cle_objet);
  } catch (err) {
    throw new FileError('storage_unavailable', 'Le stockage de fichiers est indisponible.', err);
  }
}

/** Rattache exclusivement les fichiers validés par cet auteur pour ce salon, dans la transaction du message. */
export async function attachMessageFiles(
  db: Queryable, userId: string, conversationId: string, messageId: string, fileIds: string[],
): Promise<boolean> {
  const result = await db.query(
    `WITH disponibles AS (
       SELECT id FROM fichiers
        WHERE id = ANY($4::uuid[]) AND televerse_par_id = $1 AND conversation_id = $2
          AND usage = 'piece_jointe' AND etat = 'valide' AND message_id IS NULL
        ORDER BY id FOR UPDATE
     )
     UPDATE fichiers SET message_id = $3 WHERE id IN (SELECT id FROM disponibles)`,
    [userId, conversationId, messageId, fileIds],
  );
  return result.rowCount === fileIds.length;
}
