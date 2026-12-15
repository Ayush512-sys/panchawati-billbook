import express from 'express';
import { prisma } from '../index';
import { authenticate } from '../middleware/auth.middleware';

const router = express.Router();

// Get all sales invoices
router.get('/invoices', authenticate, async (req, res) => {
  try {
    const invoices = await prisma.invoice.findMany({
      include: {
        customer: true,
        location: true,
        user: { select: { id: true, name: true, role: true } },
        items: { include: { product: true } }
      },
      orderBy: { date: 'desc' }
    });
    res.json(invoices);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

export default router;
