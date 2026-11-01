import { z } from 'zod';

import errors from '../../helpers/errors.ts';

export const AdminReportUpdateRequest = z.object({
    action: z.preprocess(
        (v) => (typeof v === 'string' ? v.toLowerCase() : v),
        z.enum(['approved', 'discarded'], errors.response_400.INVALID_ACTION_STATE),
    ),
});

export type AdminReportUpdateRequest = z.infer<typeof AdminReportUpdateRequest>;