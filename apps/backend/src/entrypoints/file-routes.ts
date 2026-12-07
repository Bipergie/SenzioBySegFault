import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { downloadFile, FileError, MAX_FILE_BYTES, uploadFile, type FileStorage } from '../modules/files/index.js';
import { getPool, isUuid, type Queryable } from '../shared/index.js';

const ERRORS: Record<FileError['code'], [number, string]> = {
  invalid_file: [400, 'Bad Request'],
  conversation_archived: [403, 'Forbidden'],
  not_found: [404, 'Not Found'],
  file_too_large: [413, 'Payload Too Large'],
  unsupported_file_type: [415, 'Unsupported Media Type'],
  storage_unavailable: [503, 'Service Unavailable'],
};

function sendError(request: FastifyRequest, reply: FastifyReply, err: unknown) {
  if (!(err instanceof FileError)) throw err;
  // Les erreurs des SDK de stockage peuvent contenir des URL signées.
  if (err.cause) request.log.error({ code: err.code }, err.message);
  const [statusCode, error] = ERRORS[err.code];
  return reply.code(statusCode).send({ statusCode, error, message: err.message, code: err.code });
}

async function parseUpload(request: FastifyRequest) {
  if (!request.isMultipart()) throw new FileError('unsupported_file_type', 'Un formulaire multipart est requis.');

  const fields = new Map<string, string>();
  let file: { filename: string; declaredType: string; bytes: Buffer } | undefined;
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const bytes = await part.toBuffer();
        if (part.fieldname !== 'file' || !part.filename?.trim() || Buffer.byteLength(part.filename) > 255 ||
            /[\x00-\x1f\x7f]/.test(part.filename)) {
          throw new FileError('invalid_file', 'Nom ou champ de fichier invalide.');
        }
        file = { filename: part.filename, declaredType: part.mimetype, bytes };
      } else {
        const { fieldname, value } = part;
        if ((fieldname !== 'usage' && fieldname !== 'conversation_id') || fields.has(fieldname) ||
            part.fieldnameTruncated || part.valueTruncated || typeof value !== 'string') {
          throw new FileError('invalid_file', 'Champ de formulaire invalide.');
        }
        fields.set(fieldname, value);
      }
    }
  } catch (err) {
    if (err instanceof FileError) throw err;
    if (err instanceof request.server.multipartErrors.RequestFileTooLargeError) {
      throw new FileError('file_too_large', 'Le fichier dépasse la taille maximale.');
    }
    throw new FileError('invalid_file', 'Formulaire multipart invalide.');
  }

  const usage = fields.get('usage');
  const conversationId = fields.get('conversation_id');
  if (!file || (usage !== 'avatar' && usage !== 'piece_jointe') ||
      (usage === 'piece_jointe' ? !isUuid(conversationId) : conversationId !== undefined)) {
    throw new FileError('invalid_file', 'Fichier, usage ou conversation invalide.');
  }
  return { ...file, usage, conversationId: conversationId ?? null } as const;
}

export async function fileRoutes(app: FastifyInstance, options: { db?: Queryable; storage?: FileStorage }) {
  // Busboy signale la limite dès qu'elle est atteinte. L'octet supplémentaire permet la taille maximale exacte.
  await app.register(multipart, {
    limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 2, fieldSize: 64, parts: 4 },
  });
  const db = () => options.db ?? getPool();
  const storage = () => {
    if (!options.storage) throw new FileError('storage_unavailable', 'Le stockage de fichiers est indisponible.');
    return options.storage;
  };

  app.post('/files', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const input = await parseUpload(request);
      const provider = storage();
      const file = await uploadFile(db(), provider, request.auth.user.id, input, () => {
        request.log.error('Échec de la compensation du téléversement.');
      });
      return reply.code(201).send(file);
    } catch (err) {
      return sendError(request, reply, err);
    }
  });

  app.get<{ Params: { fileId: string } }>('/files/:fileId/download', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const { fileId } = request.params;
      if (!isUuid(fileId)) throw new FileError('not_found', 'Fichier introuvable.');
      const provider = storage();
      return await downloadFile(db(), provider, request.auth.user.id, fileId);
    } catch (err) {
      return sendError(request, reply, err);
    }
  });
}
