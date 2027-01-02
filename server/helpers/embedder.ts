import { type CheerioAPI, load } from 'cheerio';
import { Jimp } from 'jimp';

import ctx from '../context.ts';
import { safeFetch } from './globalutils.ts';
import { logText } from './logger.ts';

const USER_AGENT = 'Bot: Mozilla/5.0 (compatible; Oldcordbot/2.0; +https://oldcordapp.com)';

const GIF_PROVIDERS: Record<string, string> = {
  'tenor.com': 'Tenor',
  'klipy.com': 'KLIPY',
};

const gifProviderOf = (url: string) => {
  const host = new URL(url).hostname.replace(/^www\./, '');
  const name = GIF_PROVIDERS[host];
  return name ? { name, url: `https://${host}` } : null;
};

interface KlipyFile {
  url: string;
  width: number;
  height: number;
}

type KlipyFormats = Partial<Record<'gif' | 'webp' | 'jpg' | 'mp4' | 'webm', KlipyFile>>;

interface KlipyItemResponse {
  result: boolean;
  data?: {
    slug: string;
    title: string;
    file: Partial<Record<'hd' | 'md' | 'sm' | 'xs', KlipyFormats>>;
  };
}

const KLIPY_URL = /^https?:\/\/(?:www\.)?klipy\.com\/(gifs|stickers)\/([\w-]+)\/?$/;

interface YouTubeOEmbed {
  title: string;
  author_name: string;
  author_url: string;
  thumbnail_url: string;
  thumbnail_width: number;
  thumbnail_height: number;
}

const hexToDecimal = (hex: string): number => {
  let cleanHex = hex;
  if (cleanHex.startsWith('#')) {
    cleanHex = cleanHex.slice(1);
  }

  return parseInt(cleanHex, 16);
};

const clampMediaDimensions = (width: number, height: number, max = 800) => {
  if (width <= max && height <= max) return { width, height };

  const scale = Math.min(max / width, max / height);

  return { width: Math.round(width * scale), height: Math.round(height * scale) };
};

export interface MediaDimensions {
  url: string;
  width: number;
  height: number;
  proxy_url?: string;
}

export interface EmbedObject {
  type?: 'rich' | 'video' | 'gifv';
  inlineMedia?: boolean;
  url?: string;
  proxy_url?: string;
  title?: string;
  description?: string | null;
  color?: number;
  image?: MediaDimensions | null;
  video?: MediaDimensions | null;
  thumbnail?: MediaDimensions | null;
  author?: {
    url: string;
    name: string;
  };
  provider?: {
    url: string;
    name: string;
  };
}

export interface CachedEmbed {
  url: string;
  embed: EmbedObject;
}

export interface Attachment {
  name: string;
  url: string;
  thumbnail_url?: string;
  width?: number;
  height?: number;
}

const embedder = {
  embed_cache: [] as CachedEmbed[],

  getEmbedInfo: async (url: string): Promise<EmbedObject | null> => {
    try {
      const content = await safeFetch(url, {
        headers: { 'User-Agent': USER_AGENT },
      });

      if (!content.ok) {
        return null;
      }

      let fetch2;
      let image_buffer;
      let image_data;

      if (
        url.endsWith('.png') ||
        url.endsWith('.jpg') ||
        url.endsWith('.jpeg') ||
        url.endsWith('.gif')
      ) {
        image_buffer = await content.arrayBuffer();
        image_data = await Jimp.read(image_buffer);

        return {
          color: 7506394,
          title: '',
          description: '',
          image: {
            url: url,
            width: image_data.bitmap.width,
            height: image_data.bitmap.height,
          },
        };
      }

      const text: string = await content.text();
      const $: CheerioAPI = load(text);
      const meta = (key: string) =>
        $(`meta[property="${key}"]`).attr('content') ?? $(`meta[name="${key}"]`).attr('content');
      const videoUrl =
        meta('og:video:secure_url') ??
        meta('og:video:url') ??
        meta('og:video') ??
        meta('twitter:player:stream');
      const videoWidth =
        parseInt(meta('og:video:width') ?? meta('twitter:player:width') ?? '') || 480;
      const videoHeight =
        parseInt(meta('og:video:height') ?? meta('twitter:player:height') ?? '') || 270;
      const description = $('meta[name="description"]').attr('content');
      const themeColor = $('meta[name="theme-color"]').attr('content');
      const ogTitle = $('meta[property="og:title"]').attr('content');
      let ogImage = meta('og:image');
      const twitterImage = meta('twitter:image');

      if (!ogImage && twitterImage) {
        ogImage = twitterImage;
      }

      const should_embed = !!(description ?? themeColor ?? ogTitle ?? ogImage);

      if (!should_embed) {
        return null;
      }

      const color = themeColor ? hexToDecimal(themeColor) : 7506394;
      const title = ogTitle ?? $('title').text();

      const embedObj: EmbedObject = {
        color: color,
        title: title,
        description: description,
      };

      if (ogImage) {
        const full_img = new URL(ogImage, url).href;

        fetch2 = await safeFetch(full_img, {
          headers: { 'User-Agent': USER_AGENT },
        });

        if (fetch2.ok) {
          image_buffer = await fetch2.arrayBuffer();

          try {
            image_data = await Jimp.read(image_buffer);
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);

            logText(
              `Jimp failed to read image to calculate dimensions for getEmbedInfo: ${ogImage}: ${errorMessage}`,
              'error',
            );

            image_data = null;
          }
        } else {
          image_data = null;
        }
      }

      if (ogImage && image_data) {
        const full_img = new URL(ogImage, url).href;

        embedObj.image = {
          url: full_img,
          width: image_data.bitmap.width,
          height: image_data.bitmap.height,
        };
      }

      if (videoUrl) {
        embedObj.video = {
          url: videoUrl,
          width: videoWidth,
          height: videoHeight,
        };
      }

      return embedObj;
    } catch (error) {
      logText(error, 'error');

      return null;
    }
  },

  embedAttachedVideo: (
    url: string,
    thumbnail_url: string,
    width: number,
    height: number,
  ): EmbedObject => {
    const videoFilename = url.split('/').pop() ?? 'video.mp4';
    const thumbFilename = thumbnail_url.split('/').pop() ?? 'thumb.png';
    const attachmentVideoUrl = `attachment://${videoFilename}`;
    const attachmentThumbUrl = `attachment://${thumbFilename}`;

    return {
      type: 'video',
      inlineMedia: true,
      url: url,
      proxy_url: url,
      thumbnail: {
        url: attachmentThumbUrl,
        proxy_url: thumbnail_url,
        width: width,
        height: height,
      },
      video: {
        url: attachmentVideoUrl,
        proxy_url: url,
        width: width,
        height: height,
      },
    };
  },

  embedYouTube: async (url: string): Promise<EmbedObject> => {
    try {
      const [oembedResult, pageResult] = await Promise.allSettled([
        fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`),
        safeFetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' } }),
      ]);

      if (oembedResult.status !== 'fulfilled' || !oembedResult.value.ok) {
        return {};
      }

      const oembed = (await oembedResult.value.json()) as YouTubeOEmbed;

      if (!oembed.title) {
        return {};
      }

      let description: string | null = null;

      if (pageResult.status === 'fulfilled' && pageResult.value.ok) {
        const $ = load(await pageResult.value.text());

        description =
          $('meta[property="og:description"]').attr('content') ??
          $('meta[name="description"]').attr('content') ??
          null;
      }

      return {
        type: 'video',
        inlineMedia: true,
        url: url,
        description: description,
        title: oembed.title,
        thumbnail: {
          proxy_url: `/proxy/${encodeURIComponent(oembed.thumbnail_url)}`,
          url: oembed.thumbnail_url,
          width: oembed.thumbnail_width,
          height: oembed.thumbnail_height,
        },
        author: {
          url: oembed.author_url,
          name: oembed.author_name,
        },
        provider: {
          url: 'https://youtube.com',
          name: 'YouTube',
        },
      };
    } catch (error) {
      logText(error, 'error');

      return {};
    }
  },

  embedKlipy: async (url: string): Promise<EmbedObject> => {
    const match = KLIPY_URL.exec(url);
    const key = process.env.KLIPY_API_KEY;

    if (!match || !key) return {};

    try {
      const [, kind, slug] = match;
      const response = await fetch(
        `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/${kind}/${encodeURIComponent(slug)}`,
        { signal: AbortSignal.timeout(5000) },
      );

      if (!response.ok) return {};

      const { data } = (await response.json()) as KlipyItemResponse;

      if (!data) return {};

      const sizes = [data.file.hd, data.file.md, data.file.sm, data.file.xs];
      const image = sizes.find((f) => f?.gif)?.gif;
      const video = sizes.find((f) => f?.mp4)?.mp4;

      if (!image) return {};

      const embed: EmbedObject = {
        type: 'gifv',
        url: url,
        provider: { name: 'KLIPY', url: 'https://klipy.com' },
        thumbnail: {
          url: image.url,
          proxy_url: `/proxy/${encodeURIComponent(image.url)}`,
          width: image.width,
          height: image.height,
        },
      };

      if (video) {
        embed.video = {
          url: video.url,
          proxy_url: `/proxy/${encodeURIComponent(video.url)}`,
          width: video.width,
          height: video.height,
        };
      }

      return embed;
    } catch (error) {
      logText(error, 'error');

      return {};
    }
  },

  generateMsgEmbeds: async (
    content: string,
    attachments: Attachment[],
    force: boolean,
  ): Promise<EmbedObject[]> => {
    const ret: EmbedObject[] = [];

    if (Array.isArray(attachments)) {
      for (const attachment of attachments) {
        const isVideo = attachment.name.endsWith('.mp4') || attachment.name.endsWith('.webm');

        if (isVideo && attachment.thumbnail_url) {
          ret.push(
            embedder.embedAttachedVideo(
              attachment.url,
              attachment.thumbnail_url,
              attachment.width ?? 400,
              attachment.height ?? 400,
            ),
          );
        }
      }
    }

    if (!ctx.config?.instance.flags.includes('EMBED_URLS')) {
      return ret;
    }

    const urls = content.match(/https?:\/\/[^\s]+/g);

    if (urls == null || urls.length > 5 || urls.length === 0) {
      return ret;
    }

    for (let currentUrl of urls) {
      const checkCache = embedder.embed_cache.find((x) => x.url === currentUrl);

      if (checkCache && !force) {
        ret.push(checkCache.embed);

        continue;
      }

      let embed: EmbedObject = {};

      if (currentUrl.includes('youtube.com/watch?v=') || currentUrl.includes('youtu.be/')) {
        embed = await embedder.embedYouTube(currentUrl);

        if (!embed.title) continue;
      }

      if (KLIPY_URL.test(currentUrl)) {
        embed = await embedder.embedKlipy(currentUrl);

        if (!embed.type) continue;
      }

      if (
        (ctx.config.custom_invite_url !== '' &&
          currentUrl.includes(ctx.config.custom_invite_url)) ||
        currentUrl.includes('/invite/') ||
        currentUrl.includes('/gifts/')
      ) {
        continue;
      }

      if (!embed.title && !embed.type) {
        const urlObj = new URL(currentUrl);

        urlObj.search = '';
        urlObj.hash = '';

        currentUrl = urlObj.toString();

        const result = await embedder.getEmbedInfo(currentUrl);

        if (result == null) {
          continue;
        }

        embed = {
          type: 'rich',
          url: currentUrl,
          color: result.color,
          description: result.description,
          title: result.title,
        };

        const gifProvider = gifProviderOf(currentUrl);

        if (gifProvider) {
          embed.type = 'gifv';
          embed.provider = gifProvider;

          if (result.image) {
            embed.thumbnail = {
              proxy_url: `/proxy/${encodeURIComponent(result.image.url)}`,
              url: result.image.url,
              width: result.image.width,
              height: result.image.height,
            };

            if (result.video) {
              embed.video = {
                url: result.video.url,
                proxy_url: `/proxy/${encodeURIComponent(result.video.url)}`,
                width: result.video.width,
                height: result.video.height,
              };
            }
          }

          delete embed.title;
          delete embed.description;
        } else if (currentUrl.endsWith('.gif')) {
          embed = {
            type: 'gifv',
            url: currentUrl,
            thumbnail: {
              proxy_url: `/proxy/${encodeURIComponent(currentUrl)}`,
              url: currentUrl,
              width: result.image?.width ?? 400,
              height: result.image?.height ?? 400,
            },
            video: {
              url: currentUrl,
              proxy_url: `/proxy/${encodeURIComponent(currentUrl)}`,
              width: result.image?.width ?? 400,
              height: result.image?.height ?? 400,
            },
          };

          delete embed.title;
          delete embed.description;
        } else {
          embed.type = 'rich';
          embed.image =
            result.image != null
              ? {
                  proxy_url: `/proxy/${encodeURIComponent(result.image.url)}`,
                  url: result.image.url,
                  ...clampMediaDimensions(result.image.width, result.image.height),
                }
              : null;
        }
      }

      ret.push(embed);

      embedder.embed_cache.push({
        url: currentUrl,
        embed: embed,
      });
    }

    return ret;
  },
};

export const {
  embed_cache,
  getEmbedInfo,
  embedAttachedVideo,
  embedYouTube,
  embedKlipy,
  generateMsgEmbeds,
} = embedder;

export default embedder;
