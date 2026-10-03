import "dotenv/config";

import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg';

import { PrismaClient } from "./generated/prisma/client/client.ts";

const connectionString = process.env.DATABASE_URL;
const pool = new pg.Pool({ connectionString });
const adapter = new PrismaPg(pool);

export const prisma = new PrismaClient({ adapter });