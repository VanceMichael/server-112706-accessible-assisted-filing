import { createApp } from '../../src/app.mjs';
import { FakeClock } from '../../src/domain/clock.mjs';
import { normalizeField } from '../../src/domain/policy.mjs';
import { loadArchive } from '../../src/source.mjs';
/** 构造测试应用：以资料引导 V1/V2，并使用可控时钟（基准 2027-04-05，处于 V1 独占受理期）。 */
export async function buildApp(clockIso = '2027-04-05T09:05:00Z') {
  const archive = await loadArchive();
  const clock = new FakeClock(clockIso);
  const app = await createApp({ archive, clock, family: '市民服务申请' });
  return { ...app, clock };
}

export function applicant(userId, channel = 'web') {
  return { userId, role: 'applicant', channel };
}

export function hotline(userId, channel = 'phone-desk') {
  return { userId, role: 'hotline', channel };
}

export function counter(userId, privateAccess = false) {
  return { userId, role: 'counter', channel: 'counter', privateAccess };
}

export function policyActor(userId = 'policy-1') {
  return { userId, role: 'policy' };
}

/** 用本地资料 A-91 的参数签发一张测试授权（U-8 / operator-11）。 */
export function grantForU8(store, actor, overrides = {}) {
  return store.issueGrant(actor, {
    applicantId: 'U-8',
    editingStaff: 'operator-11',
    scope: ['requester', 'mailTo', 'proxyContact'],
    from: '2027-04-05T09:00:00Z',
    until: '2027-04-05T09:50:00Z',
    versionId: 'V1',
    ...overrides,
  });
}

export function fieldOf(preview, key) {
  return preview.fields.find((f) => f.key === key);
}

export { normalizeField };
