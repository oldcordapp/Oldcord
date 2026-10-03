import type { Request, Response } from "express";
import { Router } from 'express';

import { applicationMiddleware } from '../helpers/middlewares.ts';

const router = Router({ mergeParams: true });

router.get('/statistics/applications/:applicationid', applicationMiddleware, (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

export default router;