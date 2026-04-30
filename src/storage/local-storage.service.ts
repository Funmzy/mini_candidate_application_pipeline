import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
  GetObjectResult,
  PutObjectResult,
  StorageService,
} from './storage.service';

const META_SUFFIX = '.meta.json';

interface LocalObjectMeta {
  mimeType: string;
  size: number;
}

/**
 * Mock S3 implementation backed by the local filesystem. Files are
 * stored under UPLOAD_DIR using their object key as the relative path.
 * A sibling `.meta.json` file persists the original mime type so we
 * can echo it back the same way S3 returns ContentType on getObject.
 */
@Injectable()
export class LocalStorageService extends StorageService {
  private readonly logger = new Logger(LocalStorageService.name);
  private readonly rootDir: string;

  constructor(config: ConfigService) {
    super();
    this.rootDir = path.resolve(
      config.get<string>('storage.uploadDir') ?? './uploads',
    );
  }

  async putObject(
    key: string,
    body: Buffer,
    mimeType: string,
  ): Promise<PutObjectResult> {
    const absolutePath = this.resolveKey(key);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, body);

    const meta: LocalObjectMeta = { mimeType, size: body.length };
    await fs.writeFile(
      absolutePath + META_SUFFIX,
      JSON.stringify(meta),
      'utf8',
    );

    this.logger.log(`Stored object key=${key} size=${body.length}`);
    return { key, size: body.length, mimeType };
  }

  async getObject(key: string): Promise<GetObjectResult> {
    const absolutePath = this.resolveKey(key);
    try {
      const [body, metaRaw] = await Promise.all([
        fs.readFile(absolutePath),
        fs.readFile(absolutePath + META_SUFFIX, 'utf8'),
      ]);
      const meta = JSON.parse(metaRaw) as LocalObjectMeta;
      return { body, size: body.length, mimeType: meta.mimeType };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundException(`Object not found: ${key}`);
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    const absolutePath = this.resolveKey(key);
    await Promise.all([
      fs.rm(absolutePath, { force: true }),
      fs.rm(absolutePath + META_SUFFIX, { force: true }),
    ]);
  }

  getSignedUrl(key: string): Promise<string> {
    return Promise.resolve(`file://${this.resolveKey(key)}`);
  }

  /**
   * Joins key with rootDir while rejecting traversal attempts ("../").
   */
  private resolveKey(key: string): string {
    const normalized = path.posix.normalize(key).replace(/^[/\\]+/, '');
    const absolute = path.resolve(this.rootDir, normalized);
    if (
      !absolute.startsWith(this.rootDir + path.sep) &&
      absolute !== this.rootDir
    ) {
      throw new Error(`Invalid storage key (path traversal): ${key}`);
    }
    return absolute;
  }
}
