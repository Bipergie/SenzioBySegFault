// Module Fichiers — droits et métadonnées
// Interface publique du module : seul fichier importable par les autres modules.
export { signDownloadUrl } from './signed-url.js';
export { attachMessageFiles, downloadFile, FileError, MAX_FILE_BYTES, uploadFile, type FileUsage } from './files.js';
export { createFileStorage, type FileStorage } from './storage.js';
export { cleanupAbandonedFiles } from './cleanup.js';
