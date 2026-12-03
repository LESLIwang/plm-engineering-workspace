/** HTTP access logs must never persist reusable authentication credentials. */
export const REQUEST_LOG_REDACTIONS = [
  'req.headers.cookie', 'req.headers.authorization', 'req.headers["x-outbox-token"]',
  'res.headers["set-cookie"]',
];
