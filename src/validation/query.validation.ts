import Joi from 'joi';

const page = Joi.number().integer().min(1);
const limit = Joi.number().integer().min(1).max(200);
const smallLimit = Joi.number().integer().min(1).max(50);
const days1to365 = Joi.number().integer().min(1).max(365);
const days1to90 = Joi.number().integer().min(1).max(90);
const search = Joi.string().trim().max(100);
const isoDate = Joi.string().trim().isoDate();

export const analyticsSummaryQuerySchema = Joi.object({
  days: days1to365,
});

export const analyticsRevenueByDayQuerySchema = Joi.object({
  days: days1to90,
});

export const analyticsHourlyQuerySchema = Joi.object({});

export const analyticsTopProductsQuerySchema = Joi.object({
  limit: smallLimit,
  days: days1to365,
});

export const auditListQuerySchema = Joi.object({
  userId: Joi.string().trim().max(100),
  action: Joi.string().trim().max(20),
  page,
  limit,
});

export const customersListQuerySchema = Joi.object({
  search,
  page,
  limit,
});

export const disputesListQuerySchema = Joi.object({
  status: Joi.string().trim().valid('open', 'under_review', 'resolved', 'rejected'),
});

export const productsListQuerySchema = Joi.object({
  search,
  category: Joi.string().trim().max(100),
  lowStock: Joi.string().valid('true', 'false'),
  includeInactive: Joi.string().valid('true', 'false'),
  page,
  limit,
});

export const queuesDeadLettersQuerySchema = Joi.object({
  queue: Joi.string().trim().max(100),
});

export const reportsExportQuerySchema = Joi.object({
  type: Joi.string().trim().valid('transactions', 'payments'),
  batchSize: Joi.number().integer().min(1).max(1000),
  limit: Joi.number().integer().min(1).max(1000),
  cursor: Joi.string().trim().max(500),
});

export const searchQuerySchema = Joi.object({
  q: Joi.string().trim().max(200).allow(''),
  types: Joi.string().trim().max(100),
  limit: smallLimit,
});

export const transactionsListQuerySchema = Joi.object({
  page,
  limit,
  cursor: Joi.string().trim().max(500),
  status: Joi.string().trim().valid('pending', 'completed', 'void', 'refunded'),
  customerId: Joi.string().trim().max(100),
  from: isoDate,
  to: isoDate,
  search,
});

export const webhookDeliveriesQuerySchema = Joi.object({
  page,
  limit,
  event: Joi.string().trim().max(100),
  status: Joi.string().trim().valid('pending', 'success', 'failed'),
});
