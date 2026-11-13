/* eslint-disable @typescript-eslint/no-non-null-assertion */
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';

import dispatcher from '../helpers/dispatcher.ts';
import errors from '../helpers/errors.ts';
import { logText } from '../helpers/logger.ts';
import { messageMiddleware } from '../helpers/middlewares.ts';
import permissions from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType } from '../types/auditlog.ts';
import { ChannelType } from '../types/channel.ts';
import { MessageType } from '../types/message.ts';
import { AuditLogService } from './services/auditLogService.ts';
import { MessageService } from './services/messageService.ts';

const router = Router({ mergeParams: true });

async function pinPermissionMiddleware(req: Request, res: Response, next: NextFunction) {
  const channel = req.channel;

  if (!channel.guild_id || (req.is_staff && req.staff_details.privilege >= 3)) {
    next();
    return;
  }

  if (
    !(await permissions.hasChannelPermissionTo(
      channel.id,
      channel.guild_id,
      req.account.id,
      'MANAGE_MESSAGES',
    ))
  ) {
    res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
    return;
  }

  next();
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const channel = req.channel;
    const pinned_messages = await prisma.message.findMany({
      where: {
        pinned: true,
        channel_id: channel.id,
      },
      include: {
        author: true,
        attachments: true,
      },
    });

    const formattedMessages = await MessageService._formatMessageBatch(
      pinned_messages,
      req.account.id,
      false,
    );

    return res.status(200).json(formattedMessages);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.put(
  '/:messageid',
  messageMiddleware,
  pinPermissionMiddleware,
  async (req: Request, res: Response) => {
    try {
      const channel = req.channel;
      const message = req.message;

      if (message.pinned) {
        //should we tell them?

        return res.status(204).send();
      }

      await prisma.message.update({
        where: {
          message_id: message.id,
        },
        data: {
          pinned: true,
        },
      });

      message.pinned = true;

      if (channel.type == ChannelType.DM || channel.type == ChannelType.GROUPDM) {
        await dispatcher.dispatchEventInPrivateChannel(channel.id, 'MESSAGE_UPDATE', message);
        await dispatcher.dispatchEventInPrivateChannel(channel.id, 'CHANNEL_PINS_UPDATE', {
          channel_id: channel.id,
          last_pin_timestamp: new Date().toISOString(),
        });

        const pin_msg = await MessageService.createSystemMessage(
          null,
          channel.id,
          MessageType.PIN,
          [req.account],
        );

        await dispatcher.dispatchEventInPrivateChannel(channel.id, 'MESSAGE_CREATE', pin_msg);
      } else {
        await AuditLogService.insertEntry(
          message.guild_id!,
          req.account.id,
          message.author.id,
          AuditLogActionType.MESSAGE_PIN,
          null,
          [],
          {
            channel_id: req.params.channelid as string,
          },
        );

        await dispatcher.dispatchEventInChannel(
          message.guild_id!,
          channel.id,
          'MESSAGE_UPDATE',
          message,
        );
        await dispatcher.dispatchEventInChannel(
          message.guild_id!,
          channel.id,
          'CHANNEL_PINS_UPDATE',
          {
            channel_id: channel.id,
            last_pin_timestamp: new Date().toISOString(),
          },
        );

        const pin_msg = await MessageService.createSystemMessage(
          message.guild_id!,
          channel.id,
          MessageType.PIN,
          [req.account],
        );

        await dispatcher.dispatchEventInChannel(
          message.guild_id!,
          channel.id,
          'MESSAGE_CREATE',
          pin_msg,
        );
      }

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:messageid',
  messageMiddleware,
  pinPermissionMiddleware,
  async (req: Request, res: Response) => {
    try {
      const channel = req.channel;
      const message = req.message;

      if (!message.pinned) {
        //should we tell them?

        return res.status(204).send();
      }

      await prisma.message.update({
        where: {
          message_id: message.id,
        },
        data: {
          pinned: false,
        },
      });

      message.pinned = false;

      if (channel.type == ChannelType.DM || channel.type == ChannelType.GROUPDM)
        await dispatcher.dispatchEventInPrivateChannel(channel.id, 'MESSAGE_UPDATE', message);
      else {
        await AuditLogService.insertEntry(
          message.guild_id!,
          req.account.id,
          message.author.id,
          AuditLogActionType.MESSAGE_UNPIN,
          null,
          [],
          {
            channel_id: req.params.channelid as string,
          },
        );

        await dispatcher.dispatchEventInChannel(
          message.guild_id!,
          channel.id,
          'MESSAGE_UPDATE',
          message,
        );
      }

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post('/ack', async (req: Request, res: Response) => {
  try {
    const userId = req.account.id;
    const channelId = req.channel.id;

    const latestPin = await prisma.message.findFirst({
      where: {
        channel_id: channelId,
        pinned: true,
      },
      orderBy: {
        message_id: 'desc',
      },
      select: {
        message_id: true,
        timestamp: true,
      },
    });

    if (latestPin) {
      const messageId = latestPin.message_id;

      await prisma.acknowledgement.upsert({
        where: {
          user_id_channel_id: {
            user_id: userId,
            channel_id: channelId,
          },
        },
        update: {
          message_id: messageId,
          last_pin_timestamp: latestPin.timestamp,
          timestamp: new Date().toISOString(),
        },
        create: {
          user_id: userId,
          channel_id: channelId,
          message_id: messageId,
          last_pin_timestamp: latestPin.timestamp,
          timestamp: new Date().toISOString(),
          mention_count: 0,
        },
      });

      await dispatcher.dispatchEventTo(userId, 'MESSAGE_ACK', {
        channel_id: channelId,
        message_id: messageId,
        manual: true,
      });
    }

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');
    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

export default router;
