import express from 'express';
import { authenticate, requireAdmin } from '../middleware/auth.middleware';
import { getEmployees, createEmployee, updateEmployee, deleteEmployee } from '../controllers/employees.controller';

const router = express.Router();

router.get('/', authenticate, getEmployees);
router.post('/', authenticate, requireAdmin, createEmployee);
router.put('/:id', authenticate, requireAdmin, updateEmployee);
router.delete('/:id', authenticate, requireAdmin, deleteEmployee);

export default router;
