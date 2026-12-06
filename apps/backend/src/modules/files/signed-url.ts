import type { GetSignedUrlConfig } from '@google-cloud/storage';

type DownloadSigningConfig = Required<Pick<GetSignedUrlConfig, 'version' | 'action'>> & {
  accessibleAt: Date;
  expires: Date;
};

type SigningBucket = {
  file(objectKey: string): {
    getSignedUrl(config: DownloadSigningConfig): Promise<[string]>;
  };
};

const DOWNLOAD_TTL_MS = 5 * 60 * 1000;

/** Signe la clé d'objet issue des métadonnées, après vérification des droits par l'appelant. */
export async function signDownloadUrl(bucket: SigningBucket, objectKey: string) {
  if (objectKey.length === 0) throw new Error('Clé d’objet manquante.');

  // Le protocole V4 exprime le début et la durée de validité en secondes entières.
  const accessibleAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(accessibleAt.getTime() + DOWNLOAD_TTL_MS);
  const [url] = await bucket.file(objectKey).getSignedUrl({ version: 'v4', action: 'read', accessibleAt, expires });
  return { url, expires_at: expires.toISOString() };
}
