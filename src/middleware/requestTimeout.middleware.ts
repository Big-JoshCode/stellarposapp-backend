import type { NextFunction, Request, Response } from 'express';

export function requestTimeout(timeoutMs: number) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setTimeout(timeoutMs, () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(503).json({
        success: false,
        error: 'Request timeout',
      });
    });
    next();
  };
}
