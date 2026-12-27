import { Snowflake as SapphireSnowflake } from '@sapphire/snowflake';
import cluster from 'cluster';
import { murmur3 } from 'murmurhash-js';

const EPOCH = 1420070400000n;
const snowflakeInstance = new SapphireSnowflake(EPOCH);

export interface DeconstructedSnowflake {
  timestamp: number;
  workerID: number;
  processID: number;
  increment: number;
  binary: string;
  date: Date;
}

let processId = BigInt(process.pid % 31);
let workerId = BigInt((cluster.worker?.id ?? 0) % 31);

export function useNodeWorker(nodeId: string, override?: number) {
  const bits = override !== undefined ? override & 1023 : murmur3(nodeId, 0) & 1023;

  workerId = BigInt(bits & 31);
  processId = BigInt(bits >> 5);
}

export function generate(): string {
  return snowflakeInstance
    .generate({
      processId,
      workerId,
    })
    .toString();
}

export function generateCustom(timestamp: number | Date): string {
  const ts = timestamp instanceof Date ? timestamp.getTime() : timestamp;

  return snowflakeInstance
    .generate({
      timestamp: BigInt(ts),
      workerId: 0n,
      processId: 0n,
      increment: 0n,
    })
    .toString();
}

export function deconstruct(snowflake: string): DeconstructedSnowflake {
  const deconstructed = snowflakeInstance.deconstruct(snowflake);
  const timestampNum = Number(deconstructed.timestamp);

  return {
    timestamp: timestampNum,
    workerID: Number(deconstructed.workerId),
    processID: Number(deconstructed.processId),
    increment: Number(deconstructed.increment),
    binary: BigInt(snowflake).toString(2).padStart(64, '0'),
    date: new Date(timestampNum),
  };
}

export function isValid(snowflake: string, maxAge: number | null = null): boolean {
  if (!/^\d+$/.test(snowflake) || snowflake.length < 11) return false;

  try {
    const result = deconstruct(snowflake);

    if (result.timestamp > Date.now() || result.timestamp < Number(EPOCH)) {
      return false;
    }

    if (maxAge != null && Date.now() - result.timestamp > maxAge) {
      return false;
    }

    if (result.workerID < 0 || result.workerID > 31) return false;
    if (result.processID < 0 || result.processID > 31) return false;
    if (result.increment < 0 || result.increment > 4095) return false;

    return true;
  } catch {
    return false;
  }
}

const Snowflake = {
  get processId() {
    return processId;
  },
  get workerId() {
    return workerId;
  },
  useNodeWorker,
  generate,
  generateCustom,
  deconstruct,
  isValid,
};

export default Snowflake;
