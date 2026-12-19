import { Router } from 'express';
import { authenticate, authorize } from '@/middleware/auth.middleware';
import { requireTwoFactorForAdmin } from '@/middleware/require2fa.middleware';
import { badRequest, notFound } from '@/middleware/error.middleware';
import { validateQuery } from '@/middleware/validate.middleware';
import { asyncHandler, sendSuccess } from '@/utils/helpers';
import { listDeadLetters, QUEUE_NAMES, requeueDeadLetter, type QueueName } from '@/utils/queue';
import { queuesDeadLettersQuerySchema } from '@/validation/query.validation';
import { listDeadLetters, purgeDeadLetters, QUEUE_NAMES, requeueDeadLetter, type QueueName } from '@/utils/queue';

const router = Router();
router.use(authenticate, authorize('admin'), requireTwoFactorForAdmin);

/** GET /dead-letters?queue=receipts - failed jobs with payload, error and stack. Admin only. */
router.get(
  '/dead-letters',
  validateQuery(queuesDeadLettersQuerySchema),
  asyncHandler(async (req, res) => {
    const raw = req.query.queue;
    let queue: QueueName | undefined;
    if (raw !== undefined) {
      if (typeof raw !== 'string' || !(QUEUE_NAMES as readonly string[]).includes(raw)) {
        throw badRequest(`queue must be one of: ${QUEUE_NAMES.join(', ')}`);
      }
      queue = raw as QueueName;
    }
    sendSuccess(res, listDeadLetters(queue));
  }),
);

/** POST /dead-letters/:id/requeue - puts the job back on its queue. Admin only. */
router.post(
  '/dead-letters/:id/requeue',
  asyncHandler(async (req, res) => {
    if (!requeueDeadLetter(req.params.id)) throw notFound('Dead-letter job');
    sendSuccess(res, { id: req.params.id, requeued: true });
  }),
);

/** Validates that :name is a known queue name and returns it. */
function requireQueueName(name: string): QueueName {
  if (!(QUEUE_NAMES as readonly string[]).includes(name)) {
    throw badRequest(`queue must be one of: ${QUEUE_NAMES.join(', ')}`);
  }
  return name as QueueName;
}

/** GET /:name/dead - dead-letter jobs for a specific queue. Admin only. */
router.get(
  '/:name/dead',
  asyncHandler(async (req, res) => {
    const queue = requireQueueName(req.params.name);
    sendSuccess(res, listDeadLetters(queue));
  }),
);

/** POST /:name/dead/:id/retry - re-enqueues a dead-letter job. Admin only. */
router.post(
  '/:name/dead/:id/retry',
  asyncHandler(async (req, res) => {
    requireQueueName(req.params.name);
    if (!requeueDeadLetter(req.params.id)) throw notFound('Dead-letter job');
    sendSuccess(res, { id: req.params.id, requeued: true });
  }),
);

/** DELETE /:name/dead - purges all dead-letter jobs for a queue. Admin only. */
router.delete(
  '/:name/dead',
  asyncHandler(async (req, res) => {
    const queue = requireQueueName(req.params.name);
    const removed = purgeDeadLetters(queue);
    sendSuccess(res, { queue, removed });
  }),
);

export default router;
