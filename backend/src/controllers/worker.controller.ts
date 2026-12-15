import { Request, Response } from 'express';
import { prisma } from '../index';

function sanitizeProductForWorker(product: any, role: string) {
  if (role === 'Admin') return product;
  const { purchase_price, ...rest } = product;
  return rest;
}

// --- Get Catalog & Branch Locations for Worker App ---
export const getWorkerCatalog = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const [products, locations, userRecord] = await Promise.all([
      prisma.product.findMany({
        include: {
          category: true,
          inventory: {
            include: { location: true }
          }
        },
        orderBy: { name: 'asc' }
      }),
      prisma.location.findMany({ orderBy: { id: 'asc' } }),
      prisma.user.findUnique({
        where: { id: authUser.id },
        select: { id: true, name: true, email: true, role: true, location_id: true, location: true }
      })
    ]);

    const safeProducts = products.map((p) => sanitizeProductForWorker(p, authUser.role));
    res.json({
      worker: userRecord,
      locations,
      products: safeProducts
    });
  } catch (error: any) {
    console.error('Worker catalog error:', error);
    res.status(500).json({ error: error.message || 'Failed to load worker catalog' });
  }
};

// --- Scan Barcode / Code / OEM for Worker App ---
export const workerScanProduct = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const rawBarcode = ((req.params.barcode as string) || '').trim();
    if (!rawBarcode) {
      return res.status(400).json({ message: 'Barcode or item code is required' });
    }

    const searchTerms = [rawBarcode, rawBarcode.toUpperCase(), rawBarcode.toLowerCase()];
    const numericId = /^\d+$/.test(rawBarcode) ? parseInt(rawBarcode, 10) : null;

    const orConditions: any[] = [
      { barcode: { in: searchTerms } },
      { code: { in: searchTerms } },
      { sku: { in: searchTerms } },
      { oem_number: { in: searchTerms } },
      { name: { contains: rawBarcode, mode: 'insensitive' } }
    ];
    if (numericId) {
      orConditions.push({ id: numericId });
    }

    const product = await prisma.product.findFirst({
      where: { OR: orConditions },
      include: {
        inventory: { include: { location: true } },
        category: true
      }
    });

    if (!product) {
      return res.status(404).json({ message: `No item found for "${rawBarcode}"` });
    }

    res.json(sanitizeProductForWorker(product, authUser.role));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// --- Execute Worker Action: Add Qty, Reduce Qty, or Sell Item ---
export const executeWorkerAction = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const userId = authUser.id;
    const {
      product_id,
      location_id,
      stock_source_location_id,
      type, // 'add' | 'reduce' | 'sell'
      quantity,
      reason,
      customer_name,
      customer_mobile,
      payment_method,
      unit_price,
      paid_amount,
      device_type,
      geo_location
    } = req.body;

    const qty = parseInt(quantity, 10);
    if (!product_id || !qty || qty <= 0) {
      return res.status(400).json({ error: 'Valid product and quantity (> 0) are required' });
    }

    if (!['add', 'reduce', 'sell'].includes(type)) {
      return res.status(400).json({ error: 'Invalid action type. Must be add, reduce, or sell.' });
    }

    // Resolve worker's current user record to get latest assigned location
    const dbUser = await prisma.user.findUnique({ where: { id: userId } });
    const activityLocationId = Number(location_id || dbUser?.location_id || 1);
    const inventoryLocationId = Number(stock_source_location_id || activityLocationId);

    const result = await prisma.$transaction(async (tx) => {
      const product = await tx.product.findUnique({ where: { id: Number(product_id) } });
      if (!product) throw new Error('Product not found');

      let inv = await tx.inventory.findUnique({
        where: {
          product_id_location_id: {
            product_id: product.id,
            location_id: inventoryLocationId
          }
        }
      });

      if (!inv) {
        inv = await tx.inventory.create({
          data: {
            product_id: product.id,
            location_id: inventoryLocationId,
            quantity: 0
          }
        });
      }

      const previous_qty = inv.quantity;
      let new_qty = previous_qty;
      let createdInvoice: any = null;
      let historyAction = 'Adjusted';
      let referenceType = 'Worker Scan';
      let referenceId: number | null = null;

      if (type === 'add') {
        new_qty = previous_qty + qty;
        historyAction = 'Increase';
        referenceType = 'Worker Scan';
      } else if (type === 'reduce') {
        if (previous_qty < qty) {
          throw new Error(`Insufficient stock in selected branch (Available: ${previous_qty} ${product.unit || 'pcs'})`);
        }
        new_qty = previous_qty - qty;
        historyAction = reason === 'Damaged' || reason === 'Missing' ? reason : 'Decrease';
        referenceType = 'Worker Scan';
      } else if (type === 'sell') {
        if (previous_qty < qty) {
          throw new Error(`Insufficient stock in selected branch (Available: ${previous_qty} ${product.unit || 'pcs'})`);
        }
        new_qty = previous_qty - qty;
        historyAction = 'Sold';
        referenceType = 'Worker Sale';

        // Resolve customer (Walk-in default or provided mobile)
        const cleanMobile = (customer_mobile || '').trim() || '0000000000';
        const cleanCustName = (customer_name || '').trim() || 'Walk-in Customer';
        let customer = await tx.customer.findUnique({ where: { mobile: cleanMobile } });
        if (!customer) {
          customer = await tx.customer.create({
            data: {
              name: cleanCustName,
              mobile: cleanMobile
            }
          });
        }

        const effectivePrice = unit_price !== undefined && unit_price !== '' ? Number(unit_price) : product.selling_price;
        const lineTotal = effectivePrice * qty;
        const pMethod = payment_method || 'Cash';
        const paid = paid_amount !== undefined && paid_amount !== ''
          ? Number(paid_amount)
          : (pMethod === 'Credit' ? 0 : lineTotal);
        const due = Math.max(0, lineTotal - paid);
        const status = due <= 0 ? 'Paid' : (paid > 0 ? 'Partial' : 'Unpaid');

        const invCount = await tx.invoice.count();
        const invoiceNumber = `INV-W-${Date.now().toString().slice(-6)}-${invCount + 1}`;

        createdInvoice = await tx.invoice.create({
          data: {
            invoice_number: invoiceNumber,
            customer_id: customer.id,
            location_id: activityLocationId,
            total_items: 1,
            total_qty: qty,
            subtotal: lineTotal,
            discount: 0,
            gst_amount: 0,
            grand_total: lineTotal,
            paid_amount: paid,
            due_amount: due,
            payment_method: pMethod,
            status,
            user_id: userId,
            items: {
              create: [{
                product_id: product.id,
                quantity: qty,
                unit_price: effectivePrice,
                discount: 0,
                gst_amount: 0,
                line_total: lineTotal
              }]
            }
          },
          include: {
            customer: true,
            location: true,
            items: true
          }
        });

        referenceId = createdInvoice.id;

        if (paid > 0) {
          await tx.payment.create({
            data: {
              amount: paid,
              payment_mode: pMethod,
              type: 'Receive',
              customer_id: customer.id,
              invoice_id: createdInvoice.id,
              remarks: `Quick sale at branch #${activityLocationId}`
            }
          });
        }

        if (due > 0) {
          await tx.customer.update({
            where: { id: customer.id },
            data: { outstanding_balance: { increment: due } }
          });
        }
      }

      const updatedInv = await tx.inventory.update({
        where: { id: inv.id },
        data: { quantity: new_qty }
      });

      const branchNote = inventoryLocationId !== activityLocationId
        ? `${reason ? reason + ' | ' : ''}Action at branch #${activityLocationId}, stock from branch #${inventoryLocationId}`
        : (reason || (type === 'sell' ? `Sold via Worker App (${payment_method || 'Cash'})` : null));

      const history = await tx.stockHistory.create({
        data: {
          product_id: product.id,
          location_id: activityLocationId,
          action: historyAction,
          quantity: qty,
          previous_qty,
          new_qty,
          user_id: userId,
          reference_type: referenceType,
          reference_id: referenceId,
          device_type: device_type || 'Worker App',
          geo_location: geo_location || null,
          notes: branchNote
        },
        include: {
          product: { select: { id: true, name: true, code: true, selling_price: true, unit: true } },
          location: true,
          user: { select: { id: true, name: true, email: true, role: true } }
        }
      });

      const updatedProduct = await tx.product.findUnique({
        where: { id: product.id },
        include: {
          category: true,
          inventory: { include: { location: true } }
        }
      });

      return {
        updatedInv,
        history,
        invoice: createdInvoice,
        product: sanitizeProductForWorker(updatedProduct, authUser.role)
      };
    });

    // Real-time broadcast to Owner App & Worker Activity Dashboard
    const io = req.app.get('io');
    if (io) {
      io.emit('stock_updated', {
        product_id: Number(product_id),
        location_id: activityLocationId,
        action: result.history.action,
        timestamp: new Date()
      });
      io.emit('worker_activity', result.history);
    }

    res.json({
      success: true,
      ...result
    });
  } catch (error: any) {
    console.error('Worker action error:', error);
    const isClientErr = error.message?.includes('Insufficient stock') || error.message?.includes('not found');
    res.status(isClientErr ? 400 : 500).json({ error: error.message || 'Action failed' });
  }
};

// --- Get Logged-In Worker's Own Recent Activity ---
export const getMyWorkerActivity = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const history = await prisma.stockHistory.findMany({
      where: { user_id: authUser.id },
      include: {
        product: { select: { id: true, name: true, code: true, selling_price: true, unit: true } },
        location: true
      },
      orderBy: { date: 'desc' },
      take: 50
    });

    res.json(history);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// --- Admin: Get 2-Branch Worker Activity Dashboard Data ---
export const getBranchWorkerActivity = async (req: Request, res: Response) => {
  try {
    const { range = 'today', location_id = 'all', user_id = 'all', action = 'all' } = req.query;

    // Determine date filter
    let dateFilter: Date | undefined;
    const now = new Date();
    if (range === 'today') {
      dateFilter = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
    } else if (range === '7d') {
      dateFilter = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    } else if (range === '30d') {
      dateFilter = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    }

    const [locations, users, allHistoryInRange, allInvoicesInRange] = await Promise.all([
      prisma.location.findMany({ orderBy: { id: 'asc' } }),
      prisma.user.findMany({
        select: { id: true, name: true, email: true, role: true, location_id: true },
        orderBy: { id: 'asc' }
      }),
      prisma.stockHistory.findMany({
        where: dateFilter ? { date: { gte: dateFilter } } : undefined,
        include: {
          product: { select: { id: true, name: true, code: true, selling_price: true, unit: true, brand: true } },
          location: true,
          user: { select: { id: true, name: true, email: true, role: true, location_id: true } }
        },
        orderBy: { date: 'desc' },
        take: 400
      }),
      prisma.invoice.findMany({
        where: {
          cancelled: false,
          ...(dateFilter ? { date: { gte: dateFilter } } : {})
        },
        include: {
          customer: { select: { id: true, name: true, mobile: true } },
          location: true,
          user: { select: { id: true, name: true, email: true, role: true } },
          items: { include: { product: { select: { id: true, name: true, code: true } } } }
        },
        orderBy: { date: 'desc' },
        take: 200
      })
    ]);

    // Map invoices by id for quick sale-value enrichment in history feed
    const invoiceById = new Map<number, any>();
    for (const inv of allInvoicesInRange) {
      invoiceById.set(inv.id, inv);
    }

    // Build per-branch summary stats
    const branches = locations.map((loc) => {
      const branchHistory = allHistoryInRange.filter((h) => h.location_id === loc.id);
      const branchInvoices = allInvoicesInRange.filter((inv) => (inv.location_id || 1) === loc.id);
      const branchWorkers = users.filter((u) => u.location_id === loc.id);

      let soldCount = 0;
      let soldQty = 0;
      let addedCount = 0;
      let addedQty = 0;
      let reducedCount = 0;
      let reducedQty = 0;

      for (const h of branchHistory) {
        if (h.action === 'Sold') {
          soldCount++;
          soldQty += h.quantity;
        } else if (h.action === 'Increase' || h.action === 'Added' || h.action === 'Purchase' || h.action === 'Returned') {
          addedCount++;
          addedQty += h.quantity;
        } else if (['Decrease', 'Damaged', 'Missing'].includes(h.action)) {
          reducedCount++;
          reducedQty += h.quantity;
        }
      }

      const soldAmount = branchInvoices.reduce((sum, inv) => sum + (inv.grand_total || 0), 0);

      return {
        id: loc.id,
        name: loc.name,
        type: loc.type,
        workers: branchWorkers,
        stats: {
          total_actions: branchHistory.length,
          sold_count: soldCount,
          sold_qty: soldQty,
          sold_amount: soldAmount,
          added_count: addedCount,
          added_qty: addedQty,
          reduced_count: reducedCount,
          reduced_qty: reducedQty,
          last_active_at: branchHistory[0]?.date || null
        }
      };
    });

    // Apply requested feed filters
    const filteredActivities = allHistoryInRange
      .filter((h) => {
        if (location_id !== 'all' && h.location_id !== Number(location_id)) return false;
        if (user_id !== 'all' && h.user_id !== Number(user_id)) return false;
        if (action === 'sold' && h.action !== 'Sold') return false;
        if (action === 'added' && !['Increase', 'Added', 'Purchase', 'Returned'].includes(h.action)) return false;
        if (action === 'reduced' && !['Decrease', 'Damaged', 'Missing'].includes(h.action)) return false;
        return true;
      })
      .map((h) => {
        const linkedInvoice = (h.reference_type === 'Worker Sale' || h.reference_type === 'Invoice') && h.reference_id
          ? invoiceById.get(h.reference_id)
          : null;
        return {
          ...h,
          sale_amount: linkedInvoice
            ? linkedInvoice.grand_total
            : (h.action === 'Sold' ? h.quantity * (h.product?.selling_price || 0) : null),
          payment_method: linkedInvoice?.payment_method || null,
          invoice_number: linkedInvoice?.invoice_number || null,
          customer_name: linkedInvoice?.customer?.name || null
        };
      });

    res.json({
      branches,
      workers: users.filter((u) => u.role !== 'Admin'),
      allUsers: users,
      activities: filteredActivities,
      recent_sales: allInvoicesInRange.filter((inv) =>
        location_id === 'all' ? true : (inv.location_id || 1) === Number(location_id)
      )
    });
  } catch (error: any) {
    console.error('Get branch worker activity error:', error);
    res.status(500).json({ error: error.message || 'Failed to load worker activity' });
  }
};
