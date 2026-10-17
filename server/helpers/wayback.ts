import { logText } from './logger.ts';

interface WaybackTimestampsResponse {
  first_ts: string | null,
  last_ts: string | null
}

export function convertTimestampToCustomFormat(timestamp: string): string {
  const dateObject = new Date(timestamp);

  const year = dateObject.getUTCFullYear();
  const month = String(dateObject.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dateObject.getUTCDate()).padStart(2, '0');
  const hours = String(dateObject.getUTCHours()).padStart(2, '0');
  const minutes = String(dateObject.getUTCMinutes()).padStart(2, '0');
  const seconds = String(dateObject.getUTCSeconds()).padStart(2, '0');

  return `${year.toString()}${month}${day}${hours}${minutes}${seconds}`;
}

export async function getTimestamps(url: string): Promise<WaybackTimestampsResponse | null> {
  try {
    const response = await fetch('https://web.archive.org/web/timemap/link/' + url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      },
    });

    if (!response.ok || !response.body) {
      return null;
    }

    let first_ts = '0';
    let last_ts = '0';

    const responseTxt = await response.text();

    const lines = responseTxt.split('\n');

    for (const line of lines) {
      if (line.toLowerCase().includes('first memento')) {
        first_ts = line.split('datetime=')[1].split('"')[1].split('"')[0];
      } else if (line.toLowerCase().includes('from=')) {
        last_ts = line.split('from=')[1].split('"')[1].split('"')[0];
      }
    }

    return {
      first_ts: convertTimestampToCustomFormat(first_ts),
      last_ts: convertTimestampToCustomFormat(last_ts),
    };
  } catch (error: unknown) {
    const errMessage = error instanceof Error ? error.message : String(error);
    logText(errMessage, 'error');

    return null;
  }
}
