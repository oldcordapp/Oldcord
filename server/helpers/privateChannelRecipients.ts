import { prisma } from '../prisma.ts';

// group_channels.recipients is a JSON array, but some older rows hold it as a JSON string lol
export function parseRecipientIds(raw: unknown): string[] {
  let value = raw;

  if (typeof value === 'string') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      value = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }

  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

export async function getPrivateChannelRecipientIds(channelId: string): Promise<string[]> {
  const [dm, group] = await Promise.all([
    prisma.dmChannel.findUnique({
      where: { id: channelId },
      select: { user1: true, user2: true },
    }),
    prisma.groupChannel.findUnique({
      where: { id: channelId },
      select: { recipients: true },
    }),
  ]);

  if (dm) return [...new Set([dm.user1, dm.user2].filter(Boolean))];

  if (group) return [...new Set(parseRecipientIds(group.recipients))];

  return [];
}
