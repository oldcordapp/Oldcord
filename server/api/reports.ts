import { Router } from 'express';

import { logText } from '../helpers/logger.ts';
const router = Router({ mergeParams: true });
import type { Request, Response } from 'express';

import { response_500 } from '../helpers/errors.ts';
import { rateLimitMiddleware, validateBody } from '../helpers/middlewares.ts';
import { generate } from '../helpers/snowflake.ts';
import { prisma } from '../prisma.ts';
import { InstanceReportCreateRequest } from '../types/requests/instanceReportCreateRequest.ts';

router.post(
  '/',
  rateLimitMiddleware('reports'),
  validateBody(InstanceReportCreateRequest),
  async (req: Request, res: Response) => {
    try {
      const { subject, description, problem, email_address } =
        req.body as InstanceReportCreateRequest;

      await prisma.instanceReport.create({
        data: {
          description: description,
          subject: subject,
          problem: problem,
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          email_address: email_address!,
          id: generate(),
          action: 'PENDING',
        },
      });

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
