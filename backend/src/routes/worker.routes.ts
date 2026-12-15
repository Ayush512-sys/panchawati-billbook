import express from 'express';
import { authenticate, requireAdmin } from '../middleware/auth.middleware';
import {
  getWorkerCatalog,
  workerScanProduct,
  executeWorkerAction,
  getMyWorkerActivity,
  getBranchWorkerActivity
} from '../controllers/worker.controller';

const router = express.Router();

router.use(authenticate);

// Worker mobile portal endpoints
router.get('/catalog', getWorkerCatalog);
router.get('/scan/:barcode', workerScanProduct);
router.post('/action', executeWorkerAction);
router.get('/my-activity', getMyWorkerActivity);

// Admin 2-Branch Worker Activity Dashboard endpoint
router.get('/activity', requireAdmin, getBranchWorkerActivity);

export default router;
