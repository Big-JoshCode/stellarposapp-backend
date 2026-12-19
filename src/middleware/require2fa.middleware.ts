import type { NextFunction, Request, Response } from 'express';
import { AppError } from '@/middleware/error.middleware';
import { TwoFactorModel } from '@/models/twoFactor.model';

export function requireTwoFactorForAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new AppError('Authentication required', 401));
  if (req.user.role !== 'admin') return next();
  if (!TwoFactorModel.isEnabled(req.user.sub)) {
    return next(
      new AppError('Two-factor authentication is required for admin accounts', 403, true, {
        code: 'TWO_FACTOR_REQUIRED',
      }),
    );
  }
  next();
}
