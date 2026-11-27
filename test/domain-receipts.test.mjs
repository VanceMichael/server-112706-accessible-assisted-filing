import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp, applicant, counter, fieldOf } from './helpers/fixtures.mjs';
import { DomainError } from '../src/domain/errors.mjs';

async function readyCase(app, applicantId = 'U-8') {
  const { store } = app;
  const caseId = await store.openCase(applicant(applicantId)).case.caseId;
  await store.patchFields(applicant(applicantId), caseId, {
    baseRevision: 0,
    changes: [
      { field: 'requester', value: '示例人甲' },
      { field: 'mailTo', value: '示例路三号' },
      { field: 'proxyContact', value: null },
    ],
  });
  await store.patchFields(counter('counter-1', true), caseId, {
    baseRevision: 1,
    changes: [{ field: 'deskNote', value: '窗口内部路由说明' }],
  });
  const rev = await store.getCase(applicant(applicantId), caseId).revision;
  await store.confirmWeb(applicant(applicantId), caseId, { revision: rev });
  return caseId;
}

test('受理编号只生成一次：同幂等键与同内容重发都返回原回执', async () => {
  const app = await buildApp();
  const caseId = await readyCase(app);
  const first = await app.store.submit(applicant('U-8'), caseId, { idempotencyKey: 'CH-1' });
  assert.equal(first.duplicate, false);

  const byKey = await app.store.submit(applicant('U-8'), caseId, { idempotencyKey: 'CH-1' });
  assert.equal(byKey.duplicate, true);
  assert.equal(byKey.receipt.receiptId, first.receipt.receiptId);

  // 不带幂等键、内容与已受理版本一致：仍返回原回执。
  const byContent = await app.store.submit(counter('counter-1', true), caseId, {});
  assert.equal(byContent.duplicate, true);
  assert.equal(byContent.receipt.receiptId, first.receipt.receiptId);
});

test('已受理后以不同内容重发：明确提示原件已经受理', async () => {
  const app = await buildApp();
  const caseId = await readyCase(app);
  const first = await app.store.submit(applicant('U-8'), caseId, { idempotencyKey: 'CH-2' });
  // 受理后状态冻结，任何修改都被拒绝。
  await assert.rejects(
    async () => app.store.patchFields(applicant('U-8'), caseId, {
      baseRevision: 2, changes: [{ field: 'mailTo', value: '试图改值' }],
    }),
    (e) => e.code === 'CASE_ACCEPTED',
  );
  // 模拟另一通道重发不同内容：新办件、不同材料、复用同一幂等键。
  const otherId = await app.store.openCase(applicant('U-8')).case.caseId;
  await assert.notEqual(otherId, caseId);
  await app.store.patchFields(applicant('U-8'), otherId, {
    baseRevision: 0,
    changes: [
      { field: 'requester', value: '示例人甲' },
      { field: 'mailTo', value: '完全不同的地址' },
      { field: 'proxyContact', value: null },
    ],
  });
  const rev = await app.store.getCase(applicant('U-8'), otherId).revision;
  await app.store.confirmWeb(applicant('U-8'), otherId, { revision: rev });
  const reused = await app.store.submit(applicant('U-8'), otherId, { idempotencyKey: 'CH-2' });
  assert.equal(reused.duplicate, true);
  assert.equal(reused.receipt.receiptId, first.receipt.receiptId);
  assert.equal(reused.receipt.caseId, caseId);
});

test('已受理办件再次提交（无幂等键）：同内容回原回执，无法构造异内容覆盖', async () => {
  const app = await buildApp();
  const caseId = await readyCase(app);
  const first = await app.store.submit(applicant('U-8'), caseId, {});
  const again = await app.store.submit(counter('counter-1', true), caseId, {});
  assert.equal(again.duplicate, true);
  assert.equal(again.receipt.receiptId, first.receipt.receiptId);
});

test('申请人可查受理材料与凭据，证据按渠道区分', async () => {
  const app = await buildApp();
  const caseId = await readyCase(app);
  const { receipt } = await app.store.submit(applicant('U-8'), caseId, { idempotencyKey: 'CH-4' });
  const view = await app.store.getReceipt(applicant('U-8'), receipt.receiptId);
  assert.equal(view.materials.values.requester, '示例人甲');
  assert.equal(view.confirmations[0].evidence.kind, 'web-preview');
  // 他人不能查看该回执。
  await assert.rejects(
    async () => app.store.getReceipt(applicant('U-99'), receipt.receiptId),
    (e) => e.code === 'RECEIPT_DENIED',
  );
});

test('窗口按版本与确认依据接件；未获私密授权看不到回答与内部说明值', async () => {
  const app = await buildApp();
  const caseId = await readyCase(app);
  await app.store.submit(counter('counter-1', true), caseId, { idempotencyKey: 'CH-5' });

  const intake = await app.store.counterIntake(counter('counter-2', false), caseId);
  assert.equal(intake.versionId, 'V1');
  assert.equal(intake.receipt.materials, null);
  assert.equal(fieldOf(intake.preview, 'deskNote').value, null);
  assert.equal(fieldOf(intake.preview, 'requester').value, null);
  // 但确认依据（谁、何时、何通道、何证据）仍可用于接件核验。
  assert.equal(intake.confirmationBasis[0].channel, 'web');
  assert.ok(intake.confirmationBasis[0].evidence.revision !== undefined);

  const privileged = await app.store.counterIntake(counter('counter-3', true), caseId);
  assert.equal(fieldOf(privileged.preview, 'requester').value, '示例人甲');
  assert.equal(privileged.receipt.materials.values.mailTo, '示例路三号');
});

test('两通道同时重发：幂等键与内容哈希保证只有一个受理编号', async () => {
  const app = await buildApp();
  const caseId = await readyCase(app);
  const results = await Promise.all([
    await app.store.submit(applicant('U-8'), caseId, { idempotencyKey: 'RACE-1' }),
    await app.store.submit(counter('counter-1', true), caseId, { idempotencyKey: 'RACE-1' }),
  ]);
  const ids = new Set(results.map((r) => r.receipt.receiptId));
  assert.equal(ids.size, 1);
  assert.equal(results[0].duplicate || results[1].duplicate, true);
});
