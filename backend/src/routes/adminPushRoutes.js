import { Router } from 'express';
import { broadcast, deliveries, campaigns } from '../controllers/adminPushController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { rateLimitByUser } from '../middleware/rateLimitByUser.js';

const router = Router();
router.use(authenticate);
router.use(requireRole('ADMIN')); // ADMIN + AUTHORITY

router.post('/broadcast', rateLimitByUser({ name: 'push-broadcast', limit: 10, windowMs: 10 * 60 * 1000 }), broadcast);
router.get('/deliveries', deliveries);
router.get('/campaigns', campaigns);

export default router;
