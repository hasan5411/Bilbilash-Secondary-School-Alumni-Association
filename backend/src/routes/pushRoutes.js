import { Router } from 'express';
import { publicKey, status, subscribe, unsubscribe } from '../controllers/pushController.js';
import { authenticate } from '../middleware/auth.js';
import { rateLimitByUser } from '../middleware/rateLimitByUser.js';

const router = Router();
router.use(authenticate);

router.get('/public-key', publicKey);
router.get('/status', status);
router.post('/subscribe', rateLimitByUser({ name: 'push-subscribe', limit: 30, windowMs: 60 * 1000 }), subscribe);
router.delete('/unsubscribe', rateLimitByUser({ name: 'push-unsubscribe', limit: 30, windowMs: 60 * 1000 }), unsubscribe);

export default router;
