import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/app.mjs';
import { createHttpServer } from '../src/server.mjs';
import { FakeClock } from '../src/domain/clock.mjs';
import { loadArchive } from '../src/source.mjs';

async function startServer() {
  const archive = await loadArchive();
  const clock = new FakeClock('2027-04-05T09:05:00Z');
  const app = await createApp({ archive, clock });
  const server = createHttpServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  return {
    base, app, clock,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

function headers(actor, extra = {}) {
  return {
    'content-type': 'application/json',
    'x-actor-id': actor.userId,
    'x-actor-role': actor.role,
    ...(actor.channel ? { 'x-channel': actor.channel } : {}),
    ...(actor.privateAccess !== undefined ? { 'x-private-access': String(actor.privateAccess) } : {}),
    ...extra,
  };
}

async function call(base, method, path, actor, body, extraHeaders) {
  const res = await fetch(base + path, {
    method,
    headers: headers(actor, extraHeaders),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

const applicant = (id, channel = 'web') => ({ userId: id, role: 'applicant', channel });
const hotline = (id) => ({ userId: id, role: 'hotline', channel: 'phone-desk' });
const independent = (id) => ({ userId: id, role: 'applicant', channel: 'independent-call' });
const counter = (id, privateAccess = false) => ({ userId: id, role: 'counter', channel: 'counter', privateAccess });
const policy = (id = 'policy-1') => ({ userId: id, role: 'policy' });

test('HTTP 端到端：网页-热线-独立确认-窗口接件的跨渠道办理', async () => {
  const s = await startServer();
  try {
    // 政策人员签发限时限范围授权。
    const grant = await call(s.base, 'POST', '/grants', policy(), {
      applicantId: 'U-8', editingStaff: 'operator-11',
      scope: ['requester', 'mailTo'],
      from: '2027-04-05T09:00:00Z', until: '2027-04-05T09:50:00Z', versionId: 'V1',
    });
    assert.equal(grant.status, 200);

    // 网页开办并填写一部分。
    const opened = await call(s.base, 'POST', '/cases', applicant('U-8'), {});
    const caseId = opened.json.data.case.caseId;
    const webEdit = await call(s.base, 'PATCH', `/cases/${caseId}`, applicant('U-8'), {
      baseRevision: 0, changes: [{ field: 'requester', value: '示例人甲' }],
    });
    assert.equal(webEdit.status, 200);

    // 热线重开返回同一办件，不丢网页数据。
    const reopen = await call(s.base, 'POST', '/cases', hotline('operator-11'), { applicantId: 'U-8' });
    assert.equal(reopen.json.data.reopened, true);
    assert.equal(reopen.json.data.case.caseId, caseId);

    // 热线补录并标明听到的回答；授权范围外字段被遮蔽。
    const phonePatch = await call(s.base, 'PATCH', `/cases/${caseId}`, hotline('operator-11'), {
      baseRevision: 1, changes: [{ field: 'mailTo', value: '示例路三号', heard: true }],
    });
    assert.equal(phonePatch.json.data.applied[0].heard, true);
    const phoneView = await call(s.base, 'GET', `/cases/${caseId}`, hotline('operator-11'));
    assert.equal(phoneView.json.data.fields.find((f) => f.key === 'proxyContact').masked, true);

    // readback 不是确认。
    const rb = await call(s.base, 'POST', `/cases/${caseId}/readbacks`, hotline('operator-11'));
    assert.match(rb.json.data.note, /不构成确认/);

    // 独立确认通道完成本人确认。
    const conf = await call(s.base, 'POST',
      `/cases/${caseId}/confirmations/independent`, independent('U-8'),
      { readbackId: rb.json.data.readbackId });
    assert.equal(conf.status, 200);
    assert.equal(conf.json.data.evidence.kind, 'independent-confirmation-package');

    // 热线提交被拒。
    const denied = await call(s.base, 'POST', `/cases/${caseId}/submit`, hotline('operator-11'), {});
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'SUBMIT_DENIED');

    // 窗口接件：无私密授权只看依据，有授权可看材料。
    const blind = await call(s.base, 'POST', `/cases/${caseId}/counter-intake`, counter('counter-9', false));
    assert.equal(blind.json.data.preview.fields[0].masked, true);
    assert.ok(blind.json.data.confirmationBasis[0].evidence.readbackId);

    // 网页本人提交，带幂等键，两通道重发只生成一次受理编号。
    const [r1, r2] = await Promise.all([
      call(s.base, 'POST', `/cases/${caseId}/submit`, applicant('U-8'), {}, { 'idempotency-key': 'NET-1' }),
      call(s.base, 'POST', `/cases/${caseId}/submit`, counter('counter-1', true), {}, { 'idempotency-key': 'NET-1' }),
    ]);
    assert.equal(r1.json.data.receipt.receiptId, r2.json.data.receipt.receiptId);

    const receipt = await call(s.base, 'GET', `/receipts/${r1.json.data.receipt.receiptId}`, applicant('U-8'));
    assert.equal(receipt.json.data.materials.values.requester, '示例人甲');
  } finally {
    await s.stop();
  }
});

test('HTTP 错误语义：缺身份 401、越权 403、并发冲突 409、受理阻塞 422', async () => {
  const s = await startServer();
  try {
    const noActor = await fetch(`${s.base}/cases`, { method: 'POST' });
    assert.equal(noActor.status, 401);

    const opened = await call(s.base, 'POST', '/cases', applicant('U-9'), {});
    const caseId = opened.json.data.case.caseId;
    const other = await call(s.base, 'GET', `/cases/${caseId}`, applicant('U-10'));
    assert.equal(other.status, 403);

    await call(s.base, 'PATCH', `/cases/${caseId}`, applicant('U-9'), {
      baseRevision: 0, changes: [{ field: 'requester', value: '甲' }],
    });
    const conflict = await call(s.base, 'PATCH', `/cases/${caseId}`, applicant('U-9'), {
      baseRevision: 0, changes: [{ field: 'mailTo', value: '乙' }],
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'REVISION_CONFLICT');

    const blocked = await call(s.base, 'POST', `/cases/${caseId}/submit`, applicant('U-9'), {});
    assert.equal(blocked.status, 422);
    assert.equal(blocked.json.error.code, 'SUBMIT_BLOCKED');
  } finally {
    await s.stop();
  }
});
