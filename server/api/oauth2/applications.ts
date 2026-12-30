import type { Request, Response } from 'express';
import { Router } from 'express';

import { logText } from '../../helpers/logger.ts';

const router = Router({ mergeParams: true });

import errors from '../../helpers/errors.ts';
import { applicationMiddleware, validateBody } from '../../helpers/middlewares.ts';
import { prisma } from '../../prisma.ts';
import { OAuthApplicationCreateRequest } from '../../types/requests/oauthApplicationCreateRequest.ts';
import { OAuthApplicationUpdateRequest } from '../../types/requests/oauthApplicationUpdateRequest.ts';
import { OAuthService } from '../services/oauthService.ts';
import { UploadService } from '../services/uploadService.ts';

router.get('/', async (req: Request, res: Response) => {
  const account = req.account;

  const apps = await prisma.application.findMany({
    where: { owner_id: account.id },
    include: { bot: true, owner: true },
  });

  res.json(apps.map((app) => OAuthService.formatApplication(app)));
});

router.post(
  '/',
  validateBody(OAuthApplicationCreateRequest),
  async (req: Request, res: Response) => {
    try {
      const { name } = req.body as OAuthApplicationCreateRequest;
      const account = req.account;

      const application = await OAuthService.createApplication(account.id, name);

      return res.status(200).json(application);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get('/:applicationid', applicationMiddleware, (req: Request, res: Response) => {
  try {
    const account = req.account;

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!req.application) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    if (req.application.owner.id != account.id) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    return res
      .status(200)
      .json(
        OAuthService.formatApplication(
          req.application as unknown as Parameters<typeof OAuthService.formatApplication>[0],
        ),
      );
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.patch(
  '/:applicationid',
  applicationMiddleware,
  validateBody(OAuthApplicationUpdateRequest),
  async (req: Request, res) => {
    const { application } = req;
    const account = req.account;
    const body = req.body as OAuthApplicationUpdateRequest;

    if (application.owner.id !== account.id) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    let icon = application.icon;

    if (body.icon === '') {
      icon = null;
    } else if (body.icon) {
      icon = await UploadService.saveImage('applications_icons', application.id, body.icon);
    }

    if (body.name) {
      application.name = body.name;
    }

    if (body.description != undefined) {
      application.description = body.description;
    }

    if (application.name.length < 2 || application.name.length > 30) {
      return res.status(400).json({
        code: 400,
        name: 'Must be between 2 and 30 characters.',
      });
    }

    if (application.description.length > 400) {
      return res.status(400).json({
        code: 400,
        description: 'Must be under 400 characters.',
      }); //to-do
    }

    const updatedApp = await prisma.application.update({
      where: { id: application.id },
      data: {
        name: body.name ?? application.name,
        description: body.description ?? application.description,
        icon: icon,
      },
      include: {
        bot: true,
        owner: true,
      },
    });

    let bot = application.bot ?? null;

    if (bot && (body.bot_public !== undefined || body.bot_require_code_grant !== undefined)) {
      bot = await prisma.bot.update({
        where: { id: application.id },
        data: {
          public: body.bot_public ?? bot.public,
          require_code_grant: body.bot_require_code_grant ?? bot.require_code_grant,
        },
      });
    }

    return res.json(OAuthService.formatApplication({ ...updatedApp, bot }));
  },
);

//I don't know if this is even necessary, yolo
router.delete('/:applicationid', applicationMiddleware, async (req: Request, res: Response) => {
  try {
    const account = req.account;
    const application = req.application;

    if (application.owner.id != account.id) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    await OAuthService.deleteApplication(application.id);

    return res.status(204).send(); //going to assume this is just a 204 for now
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post('/:applicationid/bot', applicationMiddleware, async (req: Request, res: Response) => {
  try {
    const account = req.account;
    const application = req.application;

    if (application.owner.id != account.id) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    if (application.bot) {
      return res.status(400).json({
        code: 400,
        message: 'This application has already been turned into a bot',
      });
    }

    const tryCreateBot = await OAuthService.createBot(application);

    return res.status(200).json(tryCreateBot);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/:applicationid/delete',
  applicationMiddleware,
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const application = req.application;

      if (application.owner.id != account.id) {
        return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
      }

      await OAuthService.deleteApplication(application.id);

      return res.status(204).send(); //going to assume this is just a 204 for now
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
