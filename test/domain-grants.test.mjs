import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp, applicant, hotline, policyActor, grantForU8, fieldOf } from './helpers/fixtures.mjs';
import { DomainError } from '../src/domain/errors.mjs';

async function setup() {
  const app = await buildApp();
  const { store, clock } = app;
  grantForU8(store, policyActor());
  return app;
}

test('政策版本：换版时改名且含义不变的字段建立沿用映射，改用途字段不沿用', async () => {
  const { policy } = await buildApp();
  const v2 = policy.get('V2');
  const requester = v2.carryover.find((c) => c.toKey === 'contactName');
  assert.deepEqual(requester, {
    fromKey: 'requester', toKey: 'contactName', renamed: true,
    semantic: 'owner-identity', purpose: 'contact',
  });
  const mail = v2.carryover.find((c) => c.toKey === 'replyAddress');
  assert.equal(mail.renamed, true);
  // proxyContact 的 semantic 与 purpose 都改变，不进入沿用映射。
  assert.equal(v2.carryover.some((c) => c.toKey === 'proxyContact'), false);
});

test('预览按渠道过滤：staff 字段对申请人隐藏，无授权的热线访问被拒绝', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  const own = await store.preview(applicant('U-8'), caseId);
  assert.equal(fieldOf(own, 'deskNote'), undefined);

  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [{ field: 'requester', value: '示例人甲', heard: true }],
  });
  const phone = await store.preview(hotline('operator-11'), caseId);
  assert.equal(fieldOf(phone, 'requester').value, '示例人甲');
  assert.equal(fieldOf(phone, 'deskNote'), undefined);

  await assert.rejects(
    async () => store.preview(hotline('operator-99'), caseId),
    (e) => e instanceof DomainError && e.code === 'NO_ACTIVE_GRANT',
  );
});

test('热线重开不会丢网页已填信息，且只能标记听到、不能提交', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [{ field: 'requester', value: '示例人甲', heard: true }],
  });
  // 网页接续同一办件并纠正地址。
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1,
    changes: [{ field: 'mailTo', value: '示例路三号' }],
  });
  const reopened = await store.openCase(hotline('operator-11'), { applicantId: 'U-8' });
  assert.equal(reopened.reopened, true);
  assert.equal(reopened.case.caseId, caseId);
  const preview = await store.preview(hotline('operator-11'), caseId);
  assert.equal(fieldOf(preview, 'mailTo').value, '示例路三号');

  await assert.rejects(
    async () => store.submit(hotline('operator-11'), caseId, {}),
    (e) => e.code === 'SUBMIT_DENIED',
  );
});

test('并发编辑：热线旧修订号不能无声覆盖申请人刚纠正的值', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [{ field: 'mailTo', value: '热线旧地址' }],
  });
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1,
    changes: [{ field: 'mailTo', value: '申请人新地址' }],
  });
  await assert.rejects(
    async () => store.patchFields(hotline('operator-11'), caseId, {
      baseRevision: 1,
      changes: [{ field: 'mailTo', value: '热线再覆盖' }],
    }),
    (e) => e instanceof DomainError && e.code === 'REVISION_CONFLICT' && e.details.currentRevision === 2,
  );
  const preview = await store.preview(applicant('U-8'), caseId);
  assert.equal(fieldOf(preview, 'mailTo').value, '申请人新地址');
});

test('授权限定时段：过期后热线无法再读取或填写', async () => {
  const { store, clock } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  clock.set('2027-04-05T09:51:00Z');
  await assert.rejects(
    async () => store.preview(hotline('operator-11'), caseId),
    (e) => e.code === 'NO_ACTIVE_GRANT',
  );
});

test('换班交接不扩大范围和时段，接班后原值班员失去访问权', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  const grantId = await store.preview(hotline('operator-11'), caseId).grant.grantId;
  const handover = await store.handover(hotline('operator-11'), grantId, 'operator-12');
  assert.deepEqual(handover.current.scope, ['requester', 'mailTo', 'proxyContact']);
  assert.equal(handover.current.until, '2027-04-05T09:50:00Z');
  assert.equal(handover.current.status, 'active');

  await assert.rejects(
    async () => store.preview(hotline('operator-11'), caseId),
    (e) => e.code === 'NO_ACTIVE_GRANT',
  );
  const preview = await store.preview(hotline('operator-12'), caseId);
  assert.equal(preview.grant.grantId, handover.current.grantId);
});

test('撤回授权：草稿转待核对，进行中的热线联系被终止且不能再确认', async () => {
  const { store } = await setup();
  const caseId = await store.openCase(applicant('U-8')).case.caseId;
  await store.patchFields(hotline('operator-11'), caseId, {
    baseRevision: 0,
    changes: [{ field: 'requester', value: '示例人甲', heard: true }],
  });
  const grantId = await store.preview(hotline('operator-11'), caseId).grant.grantId;
  const rb = await store.createReadback(hotline('operator-11'), caseId);
  await store.revokeGrant(applicant('U-8'), grantId);

  const view = await store.getCase(applicant('U-8'), caseId);
  assert.equal(view.status, 'pending-review');
  assert.ok(view.blockers.some((b) => b.code === 'PENDING_REVIEW'));
  // 已录内容作为待核对草稿保留。
  assert.equal(fieldOf(view, 'requester').value, '示例人甲');

  await assert.rejects(
    async () => store.preview(hotline('operator-11'), caseId),
    (e) => e.code === 'NO_ACTIVE_GRANT',
  );
  await assert.rejects(
    async () => store.confirmIndependent(applicant('U-8', 'independent-call'), caseId, { readbackId: rb.readbackId }),
    (e) => e.code === 'CONTACT_TERMINATED',
  );
  // 本人核对后可恢复草稿。
  await store.patchFields(applicant('U-8'), caseId, {
    baseRevision: 1, changes: [{ field: 'mailTo', value: '本人核对地址' }],
  });
  assert.equal(store.getCase(applicant('U-8'), caseId).status, 'draft');
});

test('授权范围外字段不可读不可改，内部字段热线不能触碰', async () => {
  const { store } = await setup();
  await store.issueGrant(policyActor(), {
    applicantId: 'U-21', editingStaff: 'operator-17',
    scope: ['requester'], from: '2027-04-05T09:00:00Z',
    until: '2027-04-05T09:50:00Z', versionId: 'V1',
  });
  const caseId = await store.openCase(applicant('U-21')).case.caseId;
  await store.patchFields(applicant('U-21'), caseId, {
    baseRevision: 0,
    changes: [{ field: 'mailTo', value: '私密地址' }],
  });
  const preview = await store.preview(hotline('operator-17'), caseId);
  assert.equal(fieldOf(preview, 'mailTo').masked, true);
  await assert.rejects(
    async () => store.patchFields(hotline('operator-17'), caseId, {
      baseRevision: 1, changes: [{ field: 'mailTo', value: '偷看' }],
    }),
    (e) => e.code === 'FIELD_DENIED',
  );
  await assert.rejects(
    async () => store.patchFields(hotline('operator-17'), caseId, {
      baseRevision: 1, changes: [{ field: 'deskNote', value: '内部' }],
    }),
    (e) => e.code === 'FIELD_DENIED',
  );
});
