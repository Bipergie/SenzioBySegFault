import { Storage } from '@google-cloud/storage';
import { Client } from 'minio';
import { signDownloadUrl } from './signed-url.js';

interface ObjectUpload {
  bytes: Buffer;
  contentType: string;
  disposition: string;
}

export interface FileStorage {
  put(key: string, upload: ObjectUpload): Promise<void>;
  remove(key: string): Promise<void>;
  sign(key: string): ReturnType<typeof signDownloadUrl>;
}

function minioClient(endpoint: string, accessKey: string, secretKey: string) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Une origine HTTP(S) MinIO est requise.');
  }
  return new Client({
    endPoint: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    useSSL: url.protocol === 'https:',
    region: 'us-east-1',
    accessKey,
    secretKey,
  });
}

/** Sélectionne le bucket Cloud Storage via ADC ou le stockage MinIO de développement. */
export function createFileStorage(env: NodeJS.ProcessEnv): FileStorage | undefined {
  const { GCS_FILES_BUCKET: gcsBucket, MINIO_FILES_ENDPOINT: endpoint } = env;
  if (gcsBucket && endpoint) throw new Error('Deux fournisseurs de stockage de fichiers sont configurés.');
  if (gcsBucket) {
    const bucket = new Storage().bucket(gcsBucket);
    return {
      async put(key, { bytes, contentType, disposition }) {
        await bucket.file(key).save(bytes, {
          resumable: false,
          preconditionOpts: { ifGenerationMatch: 0 },
          metadata: { contentType, contentDisposition: disposition, cacheControl: 'private, no-store' },
        });
      },
      async remove(key) {
        await bucket.file(key).delete({ ignoreNotFound: true });
      },
      sign: (key) => signDownloadUrl(bucket, key),
    };
  }
  if (!endpoint) return;

  const {
    MINIO_FILES_BUCKET: bucket = 'senzio-files',
    MINIO_FILES_PUBLIC_ENDPOINT: publicEndpoint = endpoint,
    MINIO_ROOT_USER: accessKey,
    MINIO_ROOT_PASSWORD: secretKey,
  } = env;
  if (!accessKey || !secretKey) throw new Error('Identifiants MinIO manquants.');
  const client = minioClient(endpoint, accessKey, secretKey);
  const signer = minioClient(publicEndpoint, accessKey, secretKey);

  let bucketReady: Promise<void> | undefined;
  async function ensureBucket(): Promise<void> {
    if (await client.bucketExists(bucket)) return;
    try {
      await client.makeBucket(bucket);
    } catch (error) {
      // Un autre processus peut créer le bucket au même moment.
      if ((error as { code?: string }).code !== 'BucketAlreadyOwnedByYou') throw error;
    }
  }

  return {
    async put(key, { bytes, contentType, disposition }) {
      bucketReady ??= ensureBucket().catch((error: unknown) => {
        bucketReady = undefined;
        throw error;
      });
      await bucketReady;
      await client.putObject(bucket, key, bytes, bytes.length, {
        'Content-Type': contentType,
        'Content-Disposition': disposition,
        'Cache-Control': 'private, no-store',
      });
    },
    async remove(key) {
      await client.removeObject(bucket, key);
    },
    sign: (key) => signDownloadUrl({
      file: (objectKey) => ({
        async getSignedUrl({ accessibleAt, expires }) {
          const duration = (expires.getTime() - accessibleAt.getTime()) / 1000;
          return [await signer.presignedGetObject(bucket, objectKey, duration, undefined, accessibleAt)];
        },
      }),
    }, key),
  };
}
