import { UploadService } from '../api/services/uploadService.ts';
import { prisma } from '../prisma.ts';

// One-off: images uploaded as GIFs before animated hashes existed were saved without the a_ prefix.
// This copies each one to a_<hash>.gif and points its row at the new hash. Old files are left alone.
// Run after building: node dist_server/scripts/animatedImageHashes.js [--dry-run]

interface Row {
  id: string;
  hash: string | null;
}

interface Target {
  dir: string;
  rows: () => Promise<Row[]>;
  save: (id: string, hash: string) => Promise<unknown>;
}

const notAnimated = (field: string) => ({
  [field]: { not: null },
  NOT: { [field]: { startsWith: 'a_' } },
});

const targets: Record<string, Target> = {
  'user avatars': {
    dir: 'avatars',
    rows: async () =>
      (
        await prisma.user.findMany({
          where: notAnimated('avatar'),
          select: { id: true, avatar: true },
        })
      ).map((r) => ({ id: r.id, hash: r.avatar })),
    save: (id, hash) => prisma.user.update({ where: { id }, data: { avatar: hash } }),
  },
  'bot avatars': {
    dir: 'avatars',
    rows: async () =>
      (
        await prisma.bot.findMany({
          where: notAnimated('avatar'),
          select: { id: true, avatar: true },
        })
      ).map((r) => ({ id: r.id, hash: r.avatar })),
    save: (id, hash) => prisma.bot.update({ where: { id }, data: { avatar: hash } }),
  },
  'webhook avatars': {
    dir: 'avatars',
    rows: async () =>
      (
        await prisma.webhook.findMany({
          where: notAnimated('avatar'),
          select: { id: true, avatar: true },
        })
      ).map((r) => ({ id: r.id, hash: r.avatar })),
    save: (id, hash) => prisma.webhook.update({ where: { id }, data: { avatar: hash } }),
  },
  'guild icons': {
    dir: 'icons',
    rows: async () =>
      (
        await prisma.guild.findMany({
          where: notAnimated('icon'),
          select: { id: true, icon: true },
        })
      ).map((r) => ({ id: r.id, hash: r.icon })),
    save: (id, hash) => prisma.guild.update({ where: { id }, data: { icon: hash } }),
  },
  'guild splashes': {
    dir: 'splashes',
    rows: async () =>
      (
        await prisma.guild.findMany({
          where: notAnimated('splash'),
          select: { id: true, splash: true },
        })
      ).map((r) => ({ id: r.id, hash: r.splash })),
    save: (id, hash) => prisma.guild.update({ where: { id }, data: { splash: hash } }),
  },
  'guild banners': {
    dir: 'banners',
    rows: async () =>
      (
        await prisma.guild.findMany({
          where: notAnimated('banner'),
          select: { id: true, banner: true },
        })
      ).map((r) => ({ id: r.id, hash: r.banner })),
    save: (id, hash) => prisma.guild.update({ where: { id }, data: { banner: hash } }),
  },
  'group DM icons': {
    dir: 'group_icons',
    rows: async () =>
      (
        await prisma.groupChannel.findMany({
          where: notAnimated('icon'),
          select: { id: true, icon: true },
        })
      ).map((r) => ({ id: r.id, hash: r.icon })),
    save: (id, hash) => prisma.groupChannel.update({ where: { id }, data: { icon: hash } }),
  },
  'application icons': {
    dir: 'applications_icons',
    rows: async () =>
      (
        await prisma.application.findMany({
          where: notAnimated('icon'),
          select: { id: true, icon: true },
        })
      ).map((r) => ({ id: r.id, hash: r.icon })),
    save: (id, hash) => prisma.application.update({ where: { id }, data: { icon: hash } }),
  },
};

const dryRun = process.argv.includes('--dry-run');

async function main() {
  console.log(
    `${dryRun ? '[dry run] ' : ''}Storage: ${UploadService.usesR2() ? `R2 (${String(UploadService.bucketName())})` : 'local'}`,
  );

  let total = 0;

  for (const [label, target] of Object.entries(targets)) {
    const rows = await target.rows();
    let migrated = 0;

    for (const { id, hash } of rows) {
      if (!hash) continue;

      try {
        const key = await UploadService.findByHash(`${target.dir}/${id}`, `${hash}.gif`);

        if (!key?.toLowerCase().endsWith('.gif')) continue;

        const newHash = `a_${hash}`;

        if (!dryRun) {
          const data = await UploadService.get(key);

          if (!data) continue;

          await UploadService.put(`${target.dir}/${id}/${newHash}.gif`, data);
          await target.save(id, newHash);
        }

        migrated++;
        console.log(`  ${label}: ${id} ${hash} -> ${newHash}`);
      } catch (error) {
        console.error(`  ${label}: ${id} failed`, error);
      }
    }

    console.log(
      `${label}: ${migrated.toString()} of ${rows.length.toString()} checked were animated`,
    );
    total += migrated;
  }

  console.log(`${dryRun ? 'Would migrate' : 'Migrated'} ${total.toString()} images`);
}

try {
  await main();
} finally {
  await prisma.$disconnect();
}
