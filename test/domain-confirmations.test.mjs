import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp, applicant, hotline, counter, policyActor, grantForU8, fieldOf } from './helpers/fixtures.mjs';
import { DomainError } from '../src/domain/errors.mjs';

async function setup() {
  const app = await buildApp();
  grantForU8(app.store, policyActor());
  return app;
}

async function fillV1(store, caseId, base = 0) {
  return store.patchFields(applicant('U-8'), caseId, {
    baseRevision: base,
    changes: [
      { field: 'requester', value: '示例人甲' },
      { field: 'mailTo', value: '示例路三号' },
      { field: 'proxyContact', value: null },
    ],
  });
}

test('网页：本人直接确认当前预览，修订号过期会被拒绝', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await fillV1(store, caseId);
  await assert.rejects(
    async () => store.confirmWeb(applicant('U-8'), caseId, { revision: 0 }),
    (e) => e.code === 'REVISION_CONFLICT',
  );
  const conf = await store.confirmWeb(applicant('U-8'), caseId, { revision: 1 });
  assert.equal(conf.channel, 'web');
  assert.equal(conf.evidence.kind, 'web-preview');
  const preview = await store.preview(applicant('U-8'), caseId);
  assert.equal(fieldOf(preview, 'requester').confirmed, true);
});

test('热线：readback 只是已告知，独立通道确认前没有确认证据', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [
      { field: 'requester', value: '示例人甲', heard: true },
      { field: 'mailTo', value: '示例路三号', heard: true },
    ],
  });
  const rb = await store.createReadback(hotline('operator-11'), caseId);
  assert.match(rb.note, /不构成确认/);
  const before = await store.listConfirmations(applicant('U-8'), caseId);
  assert.equal(before.confirmations.length, 0);
  // 录入员不能代替本人走独立确认。
  await assert.rejects(
    async () => store.confirmIndependent(hotline('operator-11'), caseId, { readbackId: rb.readbackId }),
    (e) => e.code === 'CONFIRM_DENIED',
  );
  const conf = await store.confirmIndependent(
    applicant('U-8', 'independent-call'), caseId, { readbackId: rb.readbackId },
  );
  assert.equal(conf.evidence.kind, 'independent-confirmation-package');
  assert.equal(conf.evidence.readbackId, rb.readbackId);
});

test('确认包内容在本人确认前被修改：明确停在对应字段，可重新确认或暂存', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [
      { field: 'requester', value: '示例人甲', heard: true },
      { field: 'mailTo', value: '听读旧地址', heard: true },
    ],
  });
  const rb = await store.createReadback(hotline('operator-11'), caseId);
  // 网页纠正了关键字段。
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1, changes: [{ field: 'mailTo', value: '本人新地址' }],
  });
  await assert.rejects(
    async () => store.confirmIndependent(applicant('U-8', 'independent-call'), caseId, { readbackId: rb.readbackId }),
    (e) => e.code === 'CONFIRMATION_STALE' && e.details.fields.includes('mailTo'),
  );
  // 本人选择暂存。
  const parked = await store.parkCase(applicant('U-8'), caseId, '等待重新读听');
  assert.equal(parked.status, 'parked');
});

test('换版：改名同义字段沿用确认，改用途旧答案只留档且不能补新必填', async () => {
  const app = await buildApp('2027-04-07T09:05:00Z');
  grantForU8(app.store, policyActor(), {
    from: '2027-04-07T09:00:00Z', until: '2027-04-07T09:50:00Z',
  });
  const { store } = app;
  const caseId = await store.openCase(applicant('U-8'), { versionId: 'V1' }).case.caseId;
  await fillV1(store, caseId);
  // V1 中 proxyContact 是可选、无需确认的声明，这里录一个具体回答。
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1, changes: [{ field: 'proxyContact', value: '甲指定的帮手' }],
  });
  await store.confirmWeb(applicant('U-8'), caseId, { revision: 2 });
  // V1 中 proxyContact 非确认项，不会进确认陈述；它的旧答案随迁移留档。
  const before = await store.statements(applicant('U-8'), caseId);
  assert.deepEqual(before.statements.map((s) => s.field).sort(), ['mailTo', 'requester']);

  const migration = await store.migrateCase(applicant('U-8'), caseId, { targetVersionId: 'V2' });
  assert.deepEqual(migration.carried.map((c) => `${c.from}->${c.to}`).sort(),
    ['mailTo->replyAddress', 'requester->contactName']);
  assert.deepEqual(migration.retainedAnswersForApplicantOnly, ['proxyContact']);

  const preview = await store.preview(applicant('U-8'), caseId);
  assert.equal(fieldOf(preview, 'contactName').value, '示例人甲');
  assert.equal(fieldOf(preview, 'contactName').confirmed, true);
  assert.equal(fieldOf(preview, 'replyAddress').confirmed, true);
  // V2 proxyContact 变成新的必填确认项，旧确认不能补足。
  const proxy = fieldOf(preview, 'proxyContact');
  assert.equal(proxy.value, null);
  assert.equal(proxy.confirmed, false);
  assert.ok(preview.blockers.some((b) => b.code === 'CONFIRMATION_STALE' && b.field === 'proxyContact'));

  // 改用途的旧答案只保留给本人查询，标记为不再是当前字段含义，且不进新版本数据。
  const after = await store.statements(applicant('U-8'), caseId);
  const retained = after.retainedAnswers.find((r) => r.field === 'proxyContact');
  assert.equal(retained.value, '甲指定的帮手');
  assert.equal(retained.fromVersion, 'V1');
  assert.equal(retained.reason, 'semantic-or-purpose-changed');
  assert.ok(!after.statements.some((s) => s.field === 'proxyContact'));
});

test('热线不能把旧草稿升级到新版本', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8'), { versionId: 'V1' }).case.caseId;
  await assert.rejects(
    async () => store.migrateCase(hotline('operator-11'), caseId, { targetVersionId: 'V2' }),
    (e) => e.code === 'MIGRATE_DENIED',
  );
});

test('旧授权不能查看改作新用途字段的回答', async () => {
  const app = await buildApp('2027-04-07T09:05:00Z');
  // V1 授权覆盖 V2 启用之后的时段，用于验证跨版本可见性而非时段失效。
  grantForU8(app.store, policyActor(), {
    from: '2027-04-07T09:00:00Z', until: '2027-04-07T09:50:00Z',
  });
  const { store } = app;
  const caseId = await store.openCase(applicant('U-8'), { versionId: 'V1' }).case.caseId;
  await fillV1(store, caseId);
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1, changes: [{ field: 'proxyContact', value: '甲指定的帮手' }],
  });
  await store.migrateCase(applicant('U-8'), caseId, { targetVersionId: 'V2' });
  // V1 授权仍在有效期内；V2 proxyContact 已改用途，热线视图必须遮蔽。
  const preview = await store.preview(hotline('operator-11'), caseId);
  const proxy = fieldOf(preview, 'proxyContact');
  assert.equal(proxy.masked, true);
  assert.equal(proxy.value, null);
  // 改名同义字段仍可见。
  assert.equal(fieldOf(preview, 'contactName').value, '示例人甲');
});

test('过渡受理窗口：窗口关闭后旧版本不能提交，阻塞点明确', async () => {
  const { store, clock } = await setup();
  const caseId = await store.openCase(applicant('U-8'), { versionId: 'V1' }).case.caseId;
  await fillV1(store, caseId);
  await store.confirmWeb(applicant('U-8'), caseId, { revision: 1 });
  clock.set('2027-04-10T10:00:00Z'); // lastSubmitAt 为排他界限
  assert.equal(store.preview(applicant('U-8'), caseId).windowOpen, false);
  await assert.rejects(
    async () => store.submit(applicant('U-8'), caseId, {}),
    (e) => e.code === 'SUBMIT_BLOCKED' &&
      e.details.blockers.some((b) => b.code === 'TRANSITION_WINDOW_CLOSED'),
  );
  // 本人迁移到仍受理的 V2 后可继续。
  clock.set('2027-04-10T09:00:00Z');
  const migration = await store.migrateCase(applicant('U-8'), caseId, { targetVersionId: 'V2' });
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: migration.revision,
    changes: [{ field: 'proxyContact', value: '拒绝指定' }],
  });
  const rev = await store.getCase(applicant('U-8'), caseId).revision;
  await store.confirmWeb(applicant('U-8'), caseId, { revision: rev });
  const result = await store.submit(applicant('U-8'), caseId, { idempotencyKey: 'K-1' });
  assert.equal(result.duplicate, false);
  assert.ok(result.receipt.receiptId.startsWith('R-'));
});

test('电话听读确认期间换版：旧版仍受理时尊重刚读听的承诺，不强制升级', async () => {
  const app = await buildApp('2027-04-07T12:00:00Z');
  const { store, clock } = app;
  grantForU8(store, policyActor(), {
    from: '2027-04-07T12:00:00Z', until: '2027-04-07T12:40:00Z',
  });
  const caseId = await store.openCase(applicant('U-8'), { versionId: 'V1' }).case.caseId;
  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [
      { field: 'requester', value: '示例人甲', heard: true },
      { field: 'mailTo', value: '示例路三号', heard: true },
    ],
  });
  const rb = await store.createReadback(hotline('operator-11'), caseId);
  // 此时“换版”（V2 已发布），但 V1 过渡窗口仍开放。
  assert.equal(store.preview(applicant('U-8'), caseId).versionId, 'V1');
  const conf = await store.confirmIndependent(
    applicant('U-8', 'independent-call'), caseId, { readbackId: rb.readbackId },
  );
  assert.equal(conf.versionId, 'V1');
  // 系统没有自动迁移：尊重读听承诺，按 V1 受理。
  const result = await store.submit(counter('counter-1', true), caseId, {});
  assert.equal(result.receipt.versionId, 'V1');
  clock; // 时钟保留供后续断言扩展
});

test('关键回答修改后旧确认失效，办件停在该确认项', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await fillV1(store, caseId);
  await store.confirmWeb(applicant('U-8'), caseId, { revision: 1 });
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1, changes: [{ field: 'mailTo', value: '改后的地址' }],
  });
  const preview = await store.preview(applicant('U-8'), caseId);
  assert.equal(fieldOf(preview, 'mailTo').confirmed, false);
  assert.ok(preview.blockers.some((b) => b.field === 'mailTo' && b.action === 'reconfirm'));
  await assert.rejects(
    async () => store.submit(applicant('U-8'), caseId, {}),
    (e) => e.code === 'SUBMIT_BLOCKED',
  );
});
