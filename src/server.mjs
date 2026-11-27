import { createServer } from 'node:http';
import { DomainError } from './domain/errors.mjs';

const ROLES = new Set(['applicant', 'hotline', 'counter', 'policy']);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_048_576) {
        reject(new DomainError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1MB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new DomainError(400, 'VALIDATION_ERROR', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function actorFrom(req) {
  const userId = req.headers['x-actor-id'];
  const role = req.headers['x-actor-role'] ?? 'applicant';
  if (!userId || typeof userId !== 'string') {
    throw new DomainError(401, 'UNAUTHORIZED', '缺少 X-Actor-Id 办理身份');
  }
  if (!ROLES.has(role)) {
    throw new DomainError(400, 'VALIDATION_ERROR', `未知角色 ${role}`);
  }
  const channel = req.headers['x-channel'];
  return {
    userId,
    role,
    ...(channel ? { channel } : {}),
    ...(role === 'counter' ? { privateAccess: req.headers['x-private-access'] === 'true' } : {}),
  };
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * 办理接口路由。身份由请求头携带（演示用，不含真实认证）：
 * X-Actor-Id / X-Actor-Role(applicant|hotline|counter|policy) /
 * X-Channel(web|phone-desk|independent-call|counter) / X-Private-Access。
 */
export function createHttpServer(app) {
  const { store, policy } = app;

  const routes = [
    ['GET', /^\/versions$/, () => policy.list()],
    ['GET', /^\/versions\/([^/]+)$/, (m, actor, body) => policy.get(m[1])],
    ['POST', /^\/versions$/, (m, actor, body) => {
      if (actor.role !== 'policy') throw new DomainError(403, 'ROLE_DENIED', '只有政策人员可以发布版本');
      return policy.publish(body);
    }],

    ['POST', /^\/grants$/, (m, actor, body) => store.issueGrant(actor, body)],
    ['GET', /^\/grants\/([^/]+)$/, (m, actor) => store.getGrant(actor, m[1])],
    ['POST', /^\/grants\/([^/]+)\/handover$/, (m, actor, body) =>
      store.handover(actor, m[1], body?.nextStaff)],
    ['POST', /^\/grants\/([^/]+)\/revoke$/, (m, actor, body) =>
      store.revokeGrant(actor, m[1], body?.reason)],

    ['POST', /^\/cases$/, (m, actor, body) => store.openCase(actor, body)],
    ['GET', /^\/cases\/([^/]+)$/, (m, actor) => store.getCase(actor, m[1])],
    ['GET', /^\/cases\/([^/]+)\/history$/, (m, actor) => store.history(actor, m[1])],
    ['GET', /^\/cases\/([^/]+)\/statements$/, (m, actor) => store.statements(actor, m[1])],
    ['GET', /^\/cases\/([^/]+)\/confirmations$/, (m, actor) => store.listConfirmations(actor, m[1])],
    ['PATCH', /^\/cases\/([^/]+)$/, (m, actor, body) => store.patchFields(actor, m[1], body)],
    ['POST', /^\/cases\/([^/]+)\/park$/, (m, actor, body) => store.parkCase(actor, m[1], body?.note)],
    ['POST', /^\/cases\/([^/]+)\/migrate$/, (m, actor, body) => store.migrateCase(actor, m[1], body)],
    ['POST', /^\/cases\/([^/]+)\/confirmations\/web$/, (m, actor, body) =>
      store.confirmWeb(actor, m[1], body)],
    ['POST', /^\/cases\/([^/]+)\/readbacks$/, (m, actor) => store.createReadback(actor, m[1])],
    ['POST', /^\/cases\/([^/]+)\/confirmations\/independent$/, (m, actor, body) =>
      store.confirmIndependent(actor, m[1], body)],
    ['POST', /^\/cases\/([^/]+)\/submit$/, (m, actor, body, req) =>
      store.submit(actor, m[1], {
        ...body,
        ...(req.headers['idempotency-key'] ? { idempotencyKey: req.headers['idempotency-key'] } : {}),
      })],
    ['POST', /^\/cases\/([^/]+)\/counter-intake$/, (m, actor) => store.counterIntake(actor, m[1])],

    ['GET', /^\/receipts\/([^/]+)$/, (m, actor) => store.getReceipt(actor, m[1])],
  ];

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const actor = actorFrom(req);
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      for (const [method, pattern, handler] of routes) {
        if (method !== req.method) continue;
        const match = url.pathname.match(pattern);
        if (!match) continue;
        const result = await handler(match, actor, body, req);
        return send(res, 200, { ok: true, data: result });
      }
      send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } });
    } catch (error) {
      if (error instanceof DomainError) {
        return send(res, error.status, {
          ok: false,
          error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
        });
      }
      send(res, 500, { ok: false, error: { code: 'INTERNAL', message: error.message } });
    }
  });
}
