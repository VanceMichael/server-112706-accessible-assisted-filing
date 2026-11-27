import { loadArchive } from './source.mjs';
import { PolicyService, versionFromArchive } from './domain/policy.mjs';
import { FilingStore } from './domain/store.mjs';
import { SystemClock } from './domain/clock.mjs';

/**
 * 用本地资料（data/form-register.json）引导政策版本与协助授权。
 * 资料中的授权按其字段键归属到 V1；运行期新授权由政策接口签发。
 */
export async function createApp({ archive, clock = new SystemClock(), family = '市民服务申请' } = {}) {
  const groups = archive ?? await loadArchive();
  const policy = new PolicyService();

  const versionGroup = groups.get('表单版本');
  if (versionGroup) {
    for (const [id, facts] of versionGroup) {
      policy.publish({ ...versionFromArchive(id, facts), family });
    }
  }

  const store = new FilingStore(policy, clock);

  const grantGroup = groups.get('协助授权');
  if (grantGroup) {
    for (const [id, facts] of grantGroup) {
      store.importGrant({ ...facts, id, versionId: 'V1' });
    }
  }

  return { policy, store, clock, groups };
}
