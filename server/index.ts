/* eslint-disable @typescript-eslint/restrict-template-expressions */
import Snowflake from './helpers/snowflake.js';

type JsonReviver = (
  this: unknown,
  key: string,
  value: unknown,
  context?: { source: string },
) => unknown;

// this is needed because of discord kotlin sending in id as Number and not string, and it messes precision
const originalJsonParse = JSON.parse;

(JSON.parse as unknown) = (text: string, reviver?: JsonReviver) => {
  if (typeof text !== 'string') return text;

  try {
    return originalJsonParse(
      text,
      function (this: unknown, key: string, value: unknown, context?: { source: string }) {
        let result: unknown = value;

        if (typeof value === 'number' && context?.source) {
          const rawValue = context.source;

          if (
            !Number.isSafeInteger(value) &&
            !rawValue.includes('.') &&
            !rawValue.toLowerCase().includes('e') &&
            Snowflake.isValid(rawValue)
          ) {
            result = rawValue;
          }
        }

        if (reviver) {
          return reviver.call(this, key, result, context);
        }
        return result;
      },
    );
  } catch (e) {
    console.error(e);
    return originalJsonParse(text, reviver);
  }
};

import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import fs, { existsSync, readFileSync } from 'fs';
import { createServer, Server } from 'http';
import https from 'https';
import { Jimp } from 'jimp';
import path from 'path';

import router from './api/index.js';
import gateway from './gateway.ts';
import errors from './helpers/errors.js';
import globalUtils from './helpers/globalutils.js';
import { logText } from './helpers/logger.ts';
import {
  apiVersionMiddleware,
  assetsMiddleware,
  clientMiddleware,
  corsMiddleware,
} from './helpers/middlewares.js';
const config = globalUtils.config;
const app = express();

import { Readable } from 'stream';

import { AccountService } from './api/services/accountService.ts';
import { DatabaseService } from './api/services/databaseService.ts';
import { clusterPresence, createBus, deliverLocally, sessionIndex } from './bus/index.ts';
import ctx from './context.ts';
import emailer, { type EmailConfig } from './helpers/emailer.js';
import mrServer from './mrserver.ts';
import { prisma } from './prisma.ts';
import type { Config } from './types/config.ts';
import type { Session } from './types/session.ts';
// TODO: Replace all String() or "as type" conversions with better ones

const configPath = './config.json';

if (!existsSync(configPath)) {
  console.error(
    'No config.json file exists: Please create one using config.example.json as a template.',
  );
  process.exit(1);
}

function generateInviteCode(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < 8; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

async function refreshInstanceInvites(amount: number) {
  try {
    logText('Running instance invite reset and generation...', 'OLDCORD');

    await prisma.instanceInvite.deleteMany({});

    const users = await prisma.user.findMany({
      select: { id: true },
    });

    if (users.length === 0) return;

    const totalInvitesNeeded = users.length * amount;
    const generatedCodes = new Set<string>();

    while (generatedCodes.size < totalInvitesNeeded) {
      generatedCodes.add(generateInviteCode());
    }

    const codeArray = Array.from(generatedCodes);
    let codeIndex = 0;

    const inviteData = [];

    for (const user of users) {
      for (let i = 0; i < amount; i++) {
        inviteData.push({
          code: codeArray[codeIndex++],
          issued_to_userid: user.id,
          used_by_userid: null,
        });
      }
    }

    await prisma.instanceInvite.createMany({
      data: inviteData,
      skipDuplicates: true,
    });

    logText(
      `Successfully refreshed ${amount.toString()} invites for ${users.length.toString()} users using bulk insert.`,
      'OLDCORD',
    );
  } catch (error) {
    logText(error, 'error');
  }
}

const configRead = readFileSync(configPath, 'utf8');

ctx.config ??= JSON.parse(configRead) as Config;

globalUtils.config = ctx.config;

app.set('trust proxy', 1);

const instanceInvitesAmount = ctx.config.instance.flags.find((x) => x.includes('INVITES_PER_USER'));
let instanceInvitesPerUser = 0;

if (instanceInvitesAmount) {
  try {
    instanceInvitesPerUser = parseInt(instanceInvitesAmount.split('_')[0]);

    if (instanceInvitesPerUser > 20) {
      instanceInvitesPerUser = 20;
    }

    if (instanceInvitesPerUser < 5) {
      instanceInvitesPerUser = 5;
    }
  } catch {
    instanceInvitesPerUser = 5;
  }
}

ctx.invitesPerUser = instanceInvitesPerUser;

void (async () => {
  await DatabaseService.setup();

  if (instanceInvitesPerUser > 0) {
    await refreshInstanceInvites(instanceInvitesPerUser);
  } //to-do make an automated task to give out invites once per monhth. right now it spams.
})();

ctx.gateway = gateway;
ctx.slowmodeCache = new Map();
ctx.gatewayIntentMap = new Map();
ctx.using_media_relay = globalUtils.config.mr_server.enabled;

if (process.env.MAIL_ENABLED?.toLowerCase() === 'true') {
  const config: EmailConfig = {
    fromAddress: '',
    username: '',
    password: '',
    ['api-key']: '',
    platform: '',
    host: '',
    enabled: false,
    max_per_timeframe: 0,
    timeframe_ms: 0,
    ratelimiter_modifier: 0,
  };

  try {
    config['api-key'] = process.env.BREVO_API_KEY !== '' ? process.env.BREVO_API_KEY : '';
    config.platform = process.env.MAIL_PLATFORM !== '' ? process.env.MAIL_PLATFORM : '';
    config.fromAddress =
      (process.env.MAIL_FROM_ADDRESS !== '' ? process.env.MAIL_FROM_ADDRESS : '') ?? '';
    config.host = process.env.MAIL_HOST !== '' ? process.env.MAIL_HOST : '';
    config.username = process.env.MAIL_USERNAME !== '' ? process.env.MAIL_USERNAME : '';
    config.password = process.env.MAIL_PASSWORD !== '' ? process.env.MAIL_PASSWORD : '';
    config.timeframe_ms =
      process.env.MAIL_TIMEFRAME_MS !== ''
        ? parseInt(process.env.MAIL_TIMEFRAME_MS ?? '86400000')
        : 0;
    config.ratelimiter_modifier =
      process.env.MAIL_RATELIMIT_MODIFIER !== ''
        ? parseInt(process.env.MAIL_RATELIMIT_MODIFIER ?? '1.2')
        : 1;
    config.max_per_timeframe =
      process.env.MAX_PER_TIMEFRAME !== '' ? parseInt(process.env.MAX_PER_TIMEFRAME ?? '100') : 100;
    config.enabled = true;
  } catch {
    //shut the fuck up eslint
    config.enabled = false;

    logText(
      'Failed to parse email_config from .env! Emails have been forcefully disabled on this instance. Make sure you have each entry with their corresponding "s.',
      'error',
    );
  }

  ctx.emailer = new emailer(config);
}

ctx.sessions = new Map<string, Session>();
ctx.userSessions = new Map<string, Session[]>();
ctx.guild_voice_states = new Map(); //guild_id -> voiceState[]

ctx.nodeId = config.node?.id ?? 'main';
ctx.bus = createBus(config, ctx.nodeId);

sessionIndex.attach(ctx.bus, deliverLocally);
clusterPresence.start(ctx.bus, ctx.nodeId, deliverLocally);

if (config.bus?.type === 'nats') {
  Snowflake.useNodeWorker(ctx.nodeId, config.node?.worker_id);

  logText(
    `Snowflake worker ${Snowflake.workerId}, process ${Snowflake.processId} for node "${ctx.nodeId}"`,
    'OLDCORD',
  );
}

logText(`Event bus ready (${ctx.bus.kind}, node "${ctx.nodeId}")`, 'OLDCORD');

void AccountService.repairOrphans()
  .then(({ dms, groups }) => {
    if (dms > 0 || groups > 0) {
      logText(
        `Repaired ${dms} DM(s) and ${groups} group DM(s) left by deleted accounts`,
        'OLDCORD',
      );
    }
  })
  .catch((error: unknown) => {
    logText(error, 'error');
  });

const portAppend = globalUtils.nonStandardPort ? ':' + config.port.toString() : '';
const base_url = config.base_url + portAppend;

ctx.full_url = base_url;
ctx.protocol_url = (config.secure ? 'https://' : 'http://') + config.base_url;

process.on('uncaughtException', (error) => {
  logText(error, 'error');
});

//Load certificates (if any)
let certificates: { cert: Buffer<ArrayBuffer>; key: Buffer<ArrayBuffer> } | null = null;

if (config.cert_path && config.cert_path !== '' && config.key_path && config.key_path !== '') {
  certificates = {
    cert: fs.readFileSync(config.cert_path),
    key: fs.readFileSync(config.key_path),
  };
}

//Prepare a HTTP server
let httpServer: Server | null = null;

if (certificates) {
  httpServer = https.createServer(certificates);
} else {
  httpServer = createServer();
}

let gatewayServer: Server | null = null;

if (config.port == config.ws_port) {
  //Reuse the HTTP server
  gatewayServer = httpServer;
} else {
  //Prepare a separate HTTP server for the gateway
  if (certificates) {
    gatewayServer = https.createServer(certificates);
  } else {
    gatewayServer = createServer();
  }

  gatewayServer.listen(config.ws_port, () => {
    logText(`Gateway ready on port ${config.ws_port.toString()}`, 'GATEWAY');
  });
}

gateway.ready(gatewayServer, config.debug_logs?.gateway ?? true);

if (ctx.using_media_relay) {
  ctx.mrServer = mrServer;
  ctx.mrServer.start(config.debug_logs?.mr ?? true);
}

httpServer.listen(config.port, () => {
  logText(`HTTP ready on port ${config.port.toString()}`, 'OLDCORD');
});

httpServer.on('request', app);

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Oldcord-Node', ctx.nodeId); // Which server instance responsed to the API request.
  next();
});

app.use(express.json({ limit: '10mb' }));
app.use(express.text({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(cookieParser());

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    logText(`Body Parsing Error: ${err.message}`, 'error');

    return res.status(400).json({
      code: 400,
      message: 'Malformed JSON body',
    });
  } //find the error for this

  logText(`Unhandled Error: ${err.stack?.toString() ?? ''}`, 'error');

  return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
});

app.use(corsMiddleware);

app.get('/proxy/:url', async (req: Request, res: Response) => {
  let requestUrl: string | URL | Request;
  let width = parseInt(req.query.width as string);
  let height = parseInt(req.query.height as string);

  if (width > 800) {
    width = 800;
  }

  if (height > 800) {
    height = 800;
  }

  let shouldResize = !isNaN(width) && width > 0 && !isNaN(height) && height > 0;

  try {
    requestUrl = decodeURIComponent(req.params.url as string);
  } catch {
    res.status(400).send('Invalid URL encoding.');
    return;
  }

  if (!requestUrl) {
    requestUrl = 'https://i.imgur.com/ezXZJ0h.png'; //to-do: get this from the cdn
  }

  if (!requestUrl.startsWith('http://') && !requestUrl.startsWith('https://')) {
    res.status(400).send('Invalid URL format.');
    return;
  }

  try {
    const response = await fetch(requestUrl);

    if (!response.ok) {
      res.status(400).send('Invalid URL.');
      return;
    }

    const contentType = (response.headers.get('content-type')?.toLowerCase() ?? 'image/jpeg') as
      'image/png' | 'image/jpeg' | 'image/gif' | 'image/bmp' | 'image/tiff' | 'image/x-ms-bmp';

    if (!contentType.startsWith('image/')) {
      res.status(400).send('Only images are supported via this route. Try harder.');
      return;
    }

    const isAnimatedGif = contentType === 'image/gif';

    if (isAnimatedGif) {
      shouldResize = false;
    }

    if (shouldResize) {
      const imageBuffer = await response.arrayBuffer();
      let image;

      try {
        image = await Jimp.read(imageBuffer);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);

        logText(
          `Failed to read image with Jimp for resizing: ${requestUrl}: ${errorMessage}`,
          'error',
        );

        res.status(400).send('Only images are supported via this route. Try harder.');
        return;
      }

      image.resize({ w: width, h: height });

      const finalBuffer = await image.getBuffer(contentType);

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', finalBuffer.length);
      res.status(200).send(finalBuffer);
    } else {
      res.setHeader('Content-Type', contentType);

      const contentLength = response.headers.get('content-length');

      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      if (!response.body) {
        res.status(500).send('Empty response body from target URL.');
        return;
      }

      Readable.fromWeb(response.body).pipe(res);
    }
  } catch (error) {
    logText(error, 'error');

    res.status(500).send('Internal server error.');
  }
});

app.get('/attachments/:guildid/:channelid/:filename', async (req: Request, res: Response) => {
  const guildId = path.basename(req.params.guildid as string);
  const channelId = path.basename(req.params.channelid as string);
  const fileName = path.basename(req.params.filename as string);
  const safeBabyModeExtensionsImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
  const safeBabyModeExtensionsVideo = ['.mp4', '.mov', '.webm'];
  const plainTextExtensions = ['.html', '.htm', '.txt', '.text', '.json', '.js', '.css', '.xml'];
  const baseFilePath = path.join(
    process.cwd(),
    'www_dynamic',
    'attachments',
    guildId,
    channelId,
    fileName,
  );
  const ext = path.extname(fileName).toLowerCase();

  res.setHeader('X-Content-Type-Options', 'nosniff'); //fuck you browser

  //to-do make html, text, etc files render as plain text

  try {
    const query = req.query as Record<string, string | undefined>;
    const format = query.format;
    const width = query.width;
    const height = query.height;

    if (format === 'jpeg' && safeBabyModeExtensionsVideo.includes(ext)) {
      const fixed_path = baseFilePath.replace(fileName, 'thumbnail.png');

      if (fs.existsSync(fixed_path)) {
        res.status(200).type('image/png').sendFile(fixed_path);
        return;
      }
    }

    if (!width || !height) {
      if (plainTextExtensions.includes(ext)) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', 'inline');
      } else if (
        !safeBabyModeExtensionsImage.includes(ext) &&
        !safeBabyModeExtensionsVideo.includes(ext)
      ) {
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.setHeader('Content-Type', 'application/octet-stream');
      }

      res.status(200).sendFile(baseFilePath);
      return;
    }

    if (ext === '.gif' || safeBabyModeExtensionsVideo.includes(ext)) {
      res.status(200).sendFile(baseFilePath);
      return;
    }

    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
    const resizedFileName = `${fileName.split('.').slice(0, -1).join('.')}_${width}_${height}.${mime.split('/')[1]}`;
    const resizedFilePath = path.join(
      process.cwd(),
      'www_dynamic',
      'attachments',
      guildId,
      channelId,
      resizedFileName,
    );

    if (fs.existsSync(resizedFilePath)) {
      res.status(200).type(mime).sendFile(resizedFilePath);
      return;
    }

    const imageBuffer = fs.readFileSync(baseFilePath);
    const image = await Jimp.read(imageBuffer);

    let w = parseInt(width);
    let h = parseInt(height);

    if (isNaN(w) || w > 2560 || w < 0) {
      w = 800;
      h = Math.round(image.bitmap.height * (800 / image.bitmap.width));
    }

    if (isNaN(h) || h > 1440 || h < 0) {
      h = 800;
      w = Math.round(image.bitmap.width * (800 / image.bitmap.height));
    }

    image.resize({ w, h });

    const resizedImage = await image.getBuffer(mime);

    fs.writeFileSync(resizedFilePath, resizedImage);

    res.status(200).type(mime).sendFile(resizedFilePath);
    return;
  } catch {
    if (!safeBabyModeExtensionsImage.includes(ext) && !safeBabyModeExtensionsVideo.includes(ext)) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    }

    res.status(200).sendFile(baseFilePath);
    return;
  }
});

//No one can upload to these other than the instance owner so no real risk here until we allow them to
app.get('/icons/:serverid/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(
      process.cwd(),
      'www_dynamic',
      'icons',
      req.params.serverid as string,
    );

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/app-assets/:applicationid/store/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(process.cwd(), 'www_dynamic', 'app_assets');

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    let matchedFile: string | null = null;

    if (req.params.file.includes('.mp4')) {
      matchedFile = files[1];
    } else matchedFile = files[0];

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/game-assets/:applicationid/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(process.cwd(), 'www_dynamic', 'game_assets');

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    let matchedFile: string | null = null;

    if (req.params.file.includes('.mp4')) {
      matchedFile = files[1];
    } else matchedFile = files[0];

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get(
  '/store-directory-assets/applications/:applicationId/:file',
  (req: Request, res: Response) => {
    try {
      const directoryPath = path.join(process.cwd(), 'www_dynamic', 'app_assets');

      if (!fs.existsSync(directoryPath)) {
        return res.status(404).send('File not found');
      }

      const files = fs.readdirSync(directoryPath);
      let matchedFile: string | null = null;

      if (req.params.file.includes('.mp4')) {
        matchedFile = files[1];
      } else matchedFile = files[0];

      if (!matchedFile) {
        return res.status(404).send('File not found');
      }

      const filePath = path.join(directoryPath, matchedFile);

      res.status(200).sendFile(filePath);
      return;
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

app.get('/channel-icons/:channelid/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(
      process.cwd(),
      'www_dynamic',
      'group_icons',
      req.params.channelid as string,
    );

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/app-icons/:applicationid/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(
      process.cwd(),
      'www_dynamic',
      'applications_icons',
      req.params.applicationid as string,
    );

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/splashes/:serverid/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(
      process.cwd(),
      'www_dynamic',
      'splashes',
      req.params.serverid as string,
    );

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/banners/:serverid/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(
      process.cwd(),
      'www_dynamic',
      'banners',
      req.params.serverid as string,
    );

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/avatars/:userid/:file', (req: Request, res: Response) => {
  try {
    let userid = req.params.userid;

    if (req.params.userid.includes('WEBHOOK_')) {
      userid = (req.params.userid as string).split('_')[1];
    } //to-do think of long term solution to webhook overrides

    const directoryPath = path.join(process.cwd(), 'www_dynamic', 'avatars', userid as string);

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.get('/emojis/:file', (req: Request, res: Response) => {
  try {
    const directoryPath = path.join(process.cwd(), 'www_dynamic', 'emojis');

    if (!fs.existsSync(directoryPath)) {
      return res.status(404).send('File not found');
    }

    const files = fs.readdirSync(directoryPath);
    const matchedFile = files.find((file: string) =>
      file.startsWith((req.params.file as string).split('.')[0]),
    );

    if (!matchedFile) {
      return res.status(404).send('File not found');
    }

    const filePath = path.join(directoryPath, matchedFile);

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.use('/assets', express.static(path.join(process.cwd(), 'www_static', 'assets')));

app.use('/assets', express.static(path.join(process.cwd(), 'www_dynamic', 'assets')));

app.use('/assets/:asset', assetsMiddleware);

/*
if (ctx.config.serveDesktopClient) {
  const desktop = await import('./api/desktop.js');

  app.use(desktop.default);
}
*/ //disabled. for now.

app.use(clientMiddleware);

app.get('/api/users/:userid/avatars/:file', (req: Request, res: Response) => {
  try {
    const filePath = path.join(
      process.cwd(),
      'www_dynamic',
      'avatars',
      req.params.userid as string,
      req.params.file as string,
    );

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('File not found');
    }

    res.status(200).sendFile(filePath);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

app.use('/api', apiVersionMiddleware, router);

app.get('/.well-known/spacebar', (req: Request, res: Response) => {
  return res.json({
    api: `${req.protocol}://${req.get('host') ?? 'localhost'}/api`,
  });
});

if (config.serve_selector) {
  app.get('/selector', (req: Request, res: Response) => {
    res.cookie('default_client_build', config.default_client_build || 'october_5_2017', {
      maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
    });

    if (!config.require_release_date_cookie && !req.cookies.release_date) {
      res.cookie('release_date', config.default_client_build || 'october_5_2017', {
        maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
      });
    }

    return res.send(fs.readFileSync(`./www_static/assets/selector/index.html`, 'utf8'));
  });
}

app.get('/launch', (req: Request, res: Response) => {
  if (!req.query.release_date && config.require_release_date_cookie) {
    res.redirect('/selector');
    return;
  }

  if (!config.require_release_date_cookie && !req.query.release_date) {
    req.query.release_date = config.default_client_build || 'october_5_2017';
  }

  res.cookie('release_date', req.query.release_date, {
    maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
  });

  res.cookie('default_client_build', config.default_client_build || 'october_5_2017', {
    maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
  });

  res.redirect('/');
});

app.get('/channels/:guildid/:channelid', (_req: Request, res: Response) => {
  res.redirect('/');
});

app.get('/instance', (req: Request, res: Response) => {
  const portAppend = globalUtils.nonStandardPort ? ':' + config.port.toString() : '';
  const base_url = config.base_url + portAppend;
  const captchaSecretKey = process.env.CAPTCHA_SECRET_KEY;
  const captchaSiteKey = process.env.CAPTCHA_SITE_KEY;

  res.json({
    instance: config.instance,
    custom_invite_url:
      config.custom_invite_url == '' ? base_url + '/invite' : config.custom_invite_url,
    gateway: globalUtils.generateGatewayURL(req),
    captcha_options:
      captchaSecretKey && captchaSecretKey !== '' && captchaSiteKey && captchaSiteKey !== ''
        ? { type: 'recaptchav2', secret_key: undefined, site_key: captchaSiteKey, enabled: true }
        : {},
    assets_cdn_url: config.assets_cdn_url || 'https://cdn.oldcordapp.com',
  });
});

app.get(/\/admin*/, (_req: Request, res: Response) => {
  return res.send(fs.readFileSync(`./www_static/assets/admin/index.html`, 'utf8'));
});

app.get(/.*/, (req: Request, res: Response) => {
  try {
    if (!req.client_build) {
      req.client_build = config.default_client_build || 'october_5_2017';
    }

    if (!req.client_build && config.require_release_date_cookie) {
      res.redirect('/selector');
      return;
    }

    if (
      !req.cookies.default_client_build ||
      req.cookies.default_client_build !== (config.default_client_build || 'october_5_2017')
    ) {
      res.cookie('default_client_build', config.default_client_build || 'october_5_2017', {
        maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
      });
    }

    res.sendFile(path.join(process.cwd(), 'www_static/assets/bootloader/index.html'));
  } catch (error) {
    logText(error, 'error');
    res.redirect('/selector');
    return;
  }
});
