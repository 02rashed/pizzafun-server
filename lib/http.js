export function ok(res, data, message = "Request completed successfully", status = 200) {
  return res.status(status).json({ success: true, message, data });
}

export function fail(res, status, message, extra = {}) {
  return res.status(status).json({ success: false, message, ...extra });
}

export function parsePagination(query, { defaultLimit = 12, maxLimit = 50 } = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(
    maxLimit,
    Math.max(1, Number.parseInt(query.limit, 10) || defaultLimit)
  );
  return { page, limit, skip: (page - 1) * limit };
}

export function escapeRegExp(value = "") {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function pagedResult(items, total, { page, limit }) {
  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}
