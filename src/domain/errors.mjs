export class DomainError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const errors = {
  validation: (message, details) => new DomainError(400, 'VALIDATION_ERROR', message, details),
  unauthorized: (message = '缺少办理身份') => new DomainError(401, 'UNAUTHORIZED', message),
  forbidden: (code, message, details) => new DomainError(403, code, message, details),
  notFound: (resource, id) => new DomainError(404, 'NOT_FOUND', `${resource}不存在：${id ?? ''}`.trim()),
  conflict: (code, message, details) => new DomainError(409, code, message, details),
  blocked: (code, message, details) => new DomainError(422, code, message, details),
};
