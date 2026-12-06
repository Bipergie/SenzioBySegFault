import { randomUUID } from 'node:crypto';
import { createFileStorage } from './storage.js';

let stage = 'configuration';

async function checkStorage() {
  if (!process.env.GCS_FILES_BUCKET) throw new Error('Bucket Cloud Storage manquant.');
  const storage = createFileStorage(process.env);
  if (!storage) throw new Error('Stockage de fichiers manquant.');

  const key = `sondes/deploiement/${randomUUID()}`;
  const bytes = Buffer.from('Sonde de livraison Senzio');
  try {
    stage = 'dépôt';
    await storage.put(key, { bytes, contentType: 'text/plain', disposition: 'attachment' });
    stage = 'signature';
    const { url } = await storage.sign(key);
    stage = 'téléchargement';
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!response.ok || !bytes.equals(Buffer.from(await response.arrayBuffer()))) {
      stage = `téléchargement (HTTP ${response.status})`;
      throw new Error('Téléchargement signé invalide.');
    }
  } finally {
    try {
      await storage.remove(key);
    } catch (error) {
      console.error('Échec de la suppression de l’objet temporaire Cloud Storage.');
      throw error;
    }
  }
}

try {
  await checkStorage();
  console.log('Dépôt, téléchargement signé et suppression Cloud Storage confirmés.');
} catch {
  // Les erreurs des SDK et du client HTTP peuvent contenir l’URL signée.
  console.error(`Échec de la sonde Cloud Storage à l’étape « ${stage} ».`);
  process.exitCode = 1;
}
