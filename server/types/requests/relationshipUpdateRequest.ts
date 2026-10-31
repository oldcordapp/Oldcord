import { z } from 'zod';

import { RelationshipType } from '../../types/relationship.ts';

export const RelationshipUpdateRequest = z.preprocess(
  (v) => v ?? {},
  z.object({
    type: z.preprocess(
      (v) => (v === null ? undefined : v),
      z
        .union([z.literal(RelationshipType.FRIEND), z.literal(RelationshipType.BLOCKED)], {
          error: 'Invalid relationship type.',
        })
        .optional(),
    ),
  }),
);

export type RelationshipUpdateRequest = z.infer<typeof RelationshipUpdateRequest>;