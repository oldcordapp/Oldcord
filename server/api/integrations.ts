import type { Request, Response } from 'express';
import { Router } from 'express';

import { response_500 } from '../helpers/errors.ts';
import { logText } from '../helpers/logger.ts';
import { cacheForMiddleware, rateLimitMiddleware } from '../helpers/middlewares.ts';

const router = Router({ mergeParams: true });

export interface KlipyMediaFormat {
  url: string;
  dims: [number, number];
  duration: number;
  size: number;
}

export interface KlipyMediaFormats {
  tinygif?: KlipyMediaFormat;
  gif?: KlipyMediaFormat;
  mediumgif?: KlipyMediaFormat;
  nanogif?: KlipyMediaFormat;
  mp4?: KlipyMediaFormat;
  webm?: KlipyMediaFormat;
  [key: string]: KlipyMediaFormat | undefined;
}

export interface KlipySearchResultItem {
  id: string;
  title: string;
  media_formats: KlipyMediaFormats;
  created: number;
  content_description: string;
  itemurl: string;
  url: string;
  tags: string[];
  flags: string[];
  hasaudio: boolean;
  shares: number;
  width?: number;
  height?: number;
}

export interface KlipySearchResponse {
  results: KlipySearchResultItem[];
  next?: string;
}

export interface FormattedGifResult {
  type: 'gif';
  src: string;
  url: string;
  width: number | undefined;
  height: number;
}

router.get(
  ['/tenor/search', '/giphy/search'],
  rateLimitMiddleware('tenorSearch'),
  cacheForMiddleware(60 * 30, 'public', true),
  async (req: Request, res: Response): Promise<Response> => {
    try {
      const query = req.query.q as string | undefined;

      if (process.env.KLIPY_API_KEY === '' || !process.env.KLIPY_API_KEY) {
        return res.json([]);
      }

      const baseUrl = 'https://api.klipy.com/v2/search';
      const params = new URLSearchParams({
        q: query ?? '',
        key: process.env.KLIPY_API_KEY,
        limit: '50',
        media_filter: 'tinygif',
      }).toString();

      const url = `${baseUrl}?${params}`;

      const response = await fetch(url, {
        method: 'GET',
      });

      if (!response.ok) {
        return res.status(500).json(response_500.INTERNAL_SERVER_ERROR);
      }

      const data = (await response.json()) as KlipySearchResponse;
      const results = data.results;

      const gifs: FormattedGifResult[] = results
        .map((gif): FormattedGifResult | null => {
          const media = gif.media_formats.tinygif;
          if (!media?.url) {
            return null;
          }

          return {
            type: 'gif',
            src: media.url,
            url: gif.itemurl,
            width: gif.width ?? media.dims[0],
            height: 100,
          };
        })
        .filter((g): g is FormattedGifResult => g !== null);

      return res.json(gifs);
    } catch (err) {
      logText(err, 'error');

      return res.status(500).json(response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
