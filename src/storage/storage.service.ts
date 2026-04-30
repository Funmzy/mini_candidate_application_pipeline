export const STORAGE_SERVICE = Symbol('STORAGE_SERVICE');

export interface PutObjectResult {
  key: string;
  size: number;
  mimeType: string;
}

export interface GetObjectResult {
  body: Buffer;
  size: number;
  mimeType: string;
}

/**
 * S3-shaped storage abstraction. Swap LocalStorageService for an
 * S3 / MinIO implementation without touching any callers.
 */
export abstract class StorageService {
  abstract putObject(
    key: string,
    body: Buffer,
    mimeType: string,
  ): Promise<PutObjectResult>;
  abstract getObject(key: string): Promise<GetObjectResult>;
  abstract deleteObject(key: string): Promise<void>;
  abstract getSignedUrl(key: string): Promise<string>;
}
