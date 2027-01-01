import type { Request, Response } from 'express';
import { Jimp } from 'jimp';
import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';

import globalUtils, { generateString } from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import md5 from '../../helpers/md5.ts';

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

interface SendOptions {
  headers?: Record<string, string>;
  immutable?: boolean;
}

const LOCAL_ROOT = join(process.cwd(), 'www_dynamic');
const IMMUTABLE = 'public, max-age=31536000, immutable';
const HASH_CACHE_LIMIT = 5000;

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
};

const hashCache = new Map<string, string>();
const ensuredKeys = new Set<string>();
let warnedMissingR2 = false;

function r2Config(): R2Config | null {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;

  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) {
    if (!warnedMissingR2) {
      warnedMissingR2 = true;
      logText(
        'R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY or R2_BUCKET is missing; uploads will stay on this node',
        'error',
      );
    }

    return null;
  }

  return {
    accountId: R2_ACCOUNT_ID,
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    bucket: R2_BUCKET,
  };
}

const encodeSegment = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest();

async function r2Request(
  cfg: R2Config,
  method: 'GET' | 'PUT' | 'DELETE' | 'HEAD',
  key: string | null,
  options: { query?: Record<string, string>; body?: Buffer; headers?: Record<string, string> } = {},
): Promise<globalThis.Response> {
  const host = `${cfg.accountId}.r2.cloudflarestorage.com`;
  const path =
    `/${encodeSegment(cfg.bucket)}` +
    (key !== null ? `/${key.split('/').map(encodeSegment).join('/')}` : '');
  const query = Object.entries(options.query ?? {})
    .map(([k, v]) => `${encodeSegment(k)}=${encodeSegment(v)}`)
    .sort()
    .join('&');

  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(options.body ?? '');
  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };

  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }

  const signedNames = Object.keys(headers).sort();
  const canonicalHeaders = signedNames.map((n) => `${n}:${headers[n].trim()}\n`).join('');
  const signedHeaders = signedNames.join(';');
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join(
    '\n',
  );
  const scope = `${day}/auto/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, day), 'auto'), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const { host: _host, ...sendHeaders } = headers;

  return fetch(`https://${host}${path}${query ? `?${query}` : ''}`, {
    method,
    headers: {
      ...sendHeaders,
      authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: options.body ? new Uint8Array(options.body) : undefined,
  });
}

async function r2Expect(response: globalThis.Response, action: string) {
  if (response.ok || response.status === 404) return;

  const detail = await response.text().catch(() => '');

  throw new Error(
    `R2 ${action} failed with ${response.status.toString()}: ${detail.slice(0, 200)}`,
  );
}

const decodeXml = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

function localPath(key: string): string {
  const full = join(LOCAL_ROOT, ...key.split('/'));
  const rel = relative(LOCAL_ROOT, full);

  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    throw new Error(`Refusing storage key outside www_dynamic: ${key}`);
  }

  return full;
}

function forgetKey(key: string) {
  ensuredKeys.delete(key);

  for (const [hash, cached] of hashCache) {
    if (cached === key) hashCache.delete(hash);
  }
}

async function listLocal(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const keys: string[] = [];

  for (const entry of entries) {
    const full = join(dir, entry.name);

    if (entry.isDirectory()) keys.push(...(await listLocal(full)));
    else keys.push(relative(LOCAL_ROOT, full).split(sep).join('/'));
  }

  return keys;
}

export const UploadService = {
  usesR2(): boolean {
    return r2Config() !== null;
  },

  bucketName(): string | null {
    return r2Config()?.bucket ?? null;
  },

  contentTypeFor(key: string): string {
    return CONTENT_TYPES[extname(key).toLowerCase()] ?? 'application/octet-stream';
  },

  async put(key: string, data: Buffer): Promise<void> {
    const cfg = r2Config();

    if (!cfg) {
      const path = localPath(key);

      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
      return;
    }

    const response = await r2Request(cfg, 'PUT', key, {
      body: data,
      headers: { 'content-type': this.contentTypeFor(key) },
    });

    if (!response.ok) await r2Expect(response, `upload of ${key}`);
  },

  async get(key: string): Promise<Buffer | null> {
    const cfg = r2Config();

    if (!cfg) {
      return readFile(localPath(key)).catch(() => null);
    }

    const response = await r2Request(cfg, 'GET', key);

    if (response.status === 404) return null;

    await r2Expect(response, `download of ${key}`);

    return Buffer.from(await response.arrayBuffer());
  },

  async exists(key: string): Promise<boolean> {
    const cfg = r2Config();

    if (!cfg) return existsSync(localPath(key));

    const response = await r2Request(cfg, 'HEAD', key);

    if (response.status === 404) return false;

    await r2Expect(response, `lookup of ${key}`);

    return true;
  },

  async list(prefix: string): Promise<string[]> {
    const cfg = r2Config();

    if (!cfg) return listLocal(localPath(prefix));

    const keys: string[] = [];
    let token: string | undefined;

    do {
      const query: Record<string, string> = { 'list-type': '2', prefix };

      if (token) query['continuation-token'] = token;

      const response = await r2Request(cfg, 'GET', null, { query });

      await r2Expect(response, `listing of ${prefix}`);

      const xml = await response.text();

      for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(decodeXml(match[1]));

      const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);

      token =
        xml.includes('<IsTruncated>true</IsTruncated>') && next ? decodeXml(next[1]) : undefined;
    } while (token);

    return keys;
  },

  async remove(key: string): Promise<void> {
    forgetKey(key);

    const cfg = r2Config();

    if (!cfg) {
      await rm(localPath(key), { force: true });
      return;
    }

    await r2Expect(await r2Request(cfg, 'DELETE', key), `delete of ${key}`);
  },

  async removePrefix(prefix: string): Promise<void> {
    const cfg = r2Config();

    if (!cfg) {
      await rm(localPath(prefix), { recursive: true, force: true });
      return;
    }

    const keys = await this.list(prefix.endsWith('/') ? prefix : `${prefix}/`);

    await Promise.all(keys.map((key) => this.remove(key)));
  },

  attachmentOrigin(): string {
    const cfg = globalUtils.config;

    return `${cfg.secure ? 'https' : 'http'}://${cfg.base_url}${globalUtils.nonStandardPort ? `:${String(cfg.port)}` : ''}`;
  },

  // Removes every file under each prefix, then purges the attachment and avatar urls from Cloudflare
  async removeFiles(prefixes: string[]): Promise<void> {
    const removed: string[] = [];

    for (let i = 0; i < prefixes.length; i += 10) {
      await Promise.all(
        prefixes.slice(i, i + 10).map(async (raw) => {
          const prefix = raw.endsWith('/') ? raw : `${raw}/`;
          const keys = await this.list(prefix);

          if (keys.length === 0) return;

          await this.removePrefix(prefix);
          removed.push(...keys);
        }),
      );
    }

    await this.purgeCdn(
      removed
        .filter((key) => key.startsWith('attachments/'))
        .map((key) => `${this.attachmentOrigin()}/${key}`),
    );

    const avatarDirs = new Set(
      removed.filter((key) => key.startsWith('avatars/')).map((key) => `${dirname(key)}/`),
    );
    const host = this.attachmentOrigin().replace(/^https?:\/\//, '');

    await this.purgeCdn(
      [...avatarDirs].map((dir) => `${host}/${dir}`),
      'prefixes',
    );
  },

  async purgeCdn(urls: string[], field: 'files' | 'prefixes' = 'files'): Promise<void> {
    const { CLOUDFLARE_ZONE_ID, CLOUDFLARE_PURGE_TOKEN } = process.env;

    if (!CLOUDFLARE_ZONE_ID || !CLOUDFLARE_PURGE_TOKEN || urls.length === 0) return;

    // Cloudflare takes at most 30 urls per purge request on most plans
    for (let i = 0; i < urls.length; i += 30) {
      try {
        const response = await fetch(
          `https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/purge_cache`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${CLOUDFLARE_PURGE_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ [field]: urls.slice(i, i + 30) }),
            signal: AbortSignal.timeout(5000),
          },
        );

        if (!response.ok) {
          logText(`Cloudflare cache purge failed (${response.status.toString()})`, 'error');
        }
      } catch (error) {
        logText(error, 'error');
      }
    }
  },

  async findByHash(dir: string, requested: string): Promise<string | null> {
    const base = requested.split('.')[0];
    const wanted = extname(requested).toLowerCase();

    if (!base) return null;

    const cacheKey = `${dir}/${base}${wanted}`;
    const cached = hashCache.get(cacheKey);

    if (cached) return cached;

    const names = r2Config()
      ? (await this.list(`${dir}/${base}`)).map((key) => key.slice(dir.length + 1))
      : await readdir(localPath(dir)).catch(() => [] as string[]);
    const name =
      names.find((n) => wanted && n === `${base}${wanted}`) ??
      names.find((n) => n === base || (n.startsWith(`${base}.`) && !n.includes('/')));
    const match = name ? `${dir}/${name}` : null;

    if (!match) return null;

    if (hashCache.size >= HASH_CACHE_LIMIT) {
      const oldest = hashCache.keys().next().value;

      if (oldest !== undefined) hashCache.delete(oldest);
    }

    hashCache.set(cacheKey, match);

    return match;
  },

  async staticFrameOf(gifKey: string): Promise<string | null> {
    const pngKey = gifKey.replace(/\.gif$/i, '.png');

    if (await this.exists(pngKey)) return pngKey;

    const gif = await this.get(gifKey);

    if (!gif) return null;

    const frame = await Jimp.read(gif);

    await this.put(pngKey, await frame.getBuffer('image/png'));

    return pngKey;
  },

  async ensureFrom(key: string, sourcePath: string): Promise<void> {
    if (ensuredKeys.has(key)) return;

    if (!(await this.exists(key))) {
      const cfg = r2Config();

      if (cfg) {
        await this.put(key, await readFile(sourcePath));
      } else {
        const path = localPath(key);

        await mkdir(dirname(path), { recursive: true });
        await copyFile(sourcePath, path);
      }
    }

    ensuredKeys.add(key);
  },

  async persistLocalDir(localDir: string, prefix: string): Promise<void> {
    if (!r2Config()) return;

    try {
      const entries = await readdir(localDir, { withFileTypes: true });

      await Promise.all(
        entries
          .filter((entry) => entry.isFile())
          .map(async (entry) =>
            this.put(`${prefix}/${entry.name}`, await readFile(join(localDir, entry.name))),
          ),
      );
    } finally {
      await rm(localDir, { recursive: true, force: true });
    }
  },

  async send(
    req: Request,
    res: Response,
    key: string,
    options: SendOptions = {},
  ): Promise<boolean> {
    const cfg = r2Config();
    const applyHeaders = () => {
      if (options.immutable !== false) res.setHeader('Cache-Control', IMMUTABLE);

      // uploads are served from the instance's own origin, so never let a browser render them as a page
      res.setHeader('Content-Type', this.contentTypeFor(key));
      res.setHeader('X-Content-Type-Options', 'nosniff');

      for (const [name, value] of Object.entries(options.headers ?? {})) {
        res.setHeader(name, value);
      }
    };

    if (!cfg) {
      const path = localPath(key);

      if (!existsSync(path)) return false;

      applyHeaders();
      res.status(200).sendFile(path);
      return true;
    }

    const range = req.headers.range;
    const response = await r2Request(cfg, 'GET', key, range ? { headers: { range } } : {});

    if (response.status === 404) return false;

    if (!response.ok) {
      await r2Expect(response, `download of ${key}`);
      return false;
    }

    res.status(response.status);

    for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag']) {
      const value = response.headers.get(name);

      if (value) res.setHeader(name, value);
    }

    applyHeaders();

    if (!response.body) {
      res.end();
      return true;
    }

    const body = Readable.fromWeb(response.body);

    body.on('error', (error) => {
      logText(error, 'error');
      res.destroy();
    });
    res.on('close', () => {
      body.destroy();
    });

    body.pipe(res);
    return true;
  },

  async saveImage(type: string, id: string, base64Data: string): Promise<string> {
    if (!base64Data.includes('data:image')) {
      return base64Data;
    }

    // the extension decides the content type it's served with, so only real image types are allowed
    const match = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(base64Data);

    if (!match) {
      throw new Error('Unsupported image data');
    }

    const extension = match[1].startsWith('jp') ? 'jpg' : match[1];
    const fileHash = `${extension === 'gif' ? 'a_' : ''}${md5(generateString(30))}`;

    await this.put(`${type}/${id}/${fileHash}.${extension}`, Buffer.from(match[2], 'base64'));

    return fileHash;
  },
};
