import type { Request, Response } from "express";
import { Router } from 'express';

const router = Router({ mergeParams: true });

router.get('/', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

export default router;