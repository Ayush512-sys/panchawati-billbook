import { Request, Response } from 'express';
import { prisma } from '../index';
import bcrypt from 'bcryptjs';

// Get all employees (with branch location)
export const getEmployees = async (req: Request, res: Response) => {
  try {
    const employees = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        location_id: true,
        location: {
          select: { id: true, name: true, type: true }
        },
        created_at: true
      },
      orderBy: { id: 'asc' }
    });
    res.json(employees);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch employees' });
  }
};

// Add a new employee / worker
export const createEmployee = async (req: Request, res: Response) => {
  try {
    const { name, email, password, role, location_id } = req.body;

    const cleanEmail = (email || '').trim();
    const existingUser = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (existingUser) {
      return res.status(400).json({ error: 'Username / Email already in use' });
    }

    const password_hash = await bcrypt.hash(password, 10);
    const userRole = role || 'Worker';

    const user = await prisma.user.create({
      data: {
        name: name.trim(),
        email: cleanEmail,
        password_hash,
        role: userRole,
        location_id: location_id ? Number(location_id) : null
      },
      include: {
        location: { select: { id: true, name: true, type: true } }
      }
    });

    res.status(201).json({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      location_id: user.location_id,
      location: user.location
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create employee' });
  }
};

// Update an employee (assign branch, update name/role/password)
export const updateEmployee = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, email, password, role, location_id } = req.body;

    const updateData: any = {};
    if (name !== undefined) updateData.name = name.trim();
    if (email !== undefined) updateData.email = email.trim();
    if (role !== undefined) updateData.role = role;
    if (location_id !== undefined) updateData.location_id = location_id ? Number(location_id) : null;
    if (password && password.trim() !== '') {
      updateData.password_hash = await bcrypt.hash(password.trim(), 10);
    }

    const updated = await prisma.user.update({
      where: { id: Number(id) },
      data: updateData,
      include: {
        location: { select: { id: true, name: true, type: true } }
      }
    });

    res.json({
      id: updated.id,
      name: updated.name,
      email: updated.email,
      role: updated.role,
      location_id: updated.location_id,
      location: updated.location
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update employee' });
  }
};

// Delete an employee
export const deleteEmployee = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // Prevent deleting the last admin
    const user = await prisma.user.findUnique({ where: { id: Number(id) } });
    if (user?.role === 'Admin') {
      const adminCount = await prisma.user.count({ where: { role: 'Admin' } });
      if (adminCount <= 1) {
        return res.status(400).json({ error: 'Cannot delete the last admin user' });
      }
    }

    await prisma.user.delete({ where: { id: Number(id) } });
    res.json({ message: 'Employee deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete employee' });
  }
};
