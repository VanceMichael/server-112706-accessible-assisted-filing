import { randomUUID } from 'node:crypto';
import { errors, DomainError } from './errors.mjs';
import { hashObject } from './policy.mjs';

const STAFF_ROLES = new Set(['hotline', 'counter', 'policy']);

function mutex() {
  let chain = Promise.resolve();
  return (task) => {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  };
}

export class FilingStore {
  #policy;
  #clock;
  #cases = new Map();
  #grants = new Map();
  #readbacks = new Map();
  #receipts = new Map();
  #locks = new Map();
  #idempotency = new Map();

  constructor(policy, clock) {
    this.#policy = policy;
    this.#clock = clock;
  }

  get policy() {
    return this.#policy;
  }

  #withCaseLock(caseId, task) {
    let lock = this.#locks.get(caseId);
    if (!lock) {
      lock = mutex();
      this.#locks.set(caseId, lock);
    }
    return lock(task);
  }

  #newId(prefix) {
    return `${prefix}-${randomUUID().slice(0, 8)}`;
  }

  // ---------- 身份与授权 ----------

  #requireActor(actor) {
    if (!actor || typeof actor.userId !== 'string' || !actor.userId) {
      throw errors.unauthorized();
    }
    return actor;
  }

  #isStaff(actor) {
    return STAFF_ROLES.has(actor.role);
  }

  #requireRole(actor, roles) {
    this.#requireActor(actor);
    if (!roles.includes(actor.role)) {
      throw errors.forbidden('ROLE_DENIED', `当前角色 ${actor.role} 不能执行该操作`);
    }
  }

  #getCase(caseId) {
    const c = this.#cases.get(caseId);
    if (!c) throw errors.notFound('办件', caseId);
    return c;
  }

  #getGrant(grantId) {
    const g = this.#grants.get(grantId);
    if (!g) throw errors.notFound('协助授权', grantId);
    return g;
  }

  #grantActive(grant, now = this.#clock.now()) {
    if (grant.status !== 'active') return false;
    if (now < grant.from || now > grant.until) return false;
    return true;
  }

  /** 热线值班员当前对该申请人有效的授权（不限版本，跨版本可见性由 #scopeAllows 判定）。 */
  activeGrantFor(actor, applicantId, versionId) {
    if (actor?.role !== 'hotline') return null;
    const now = this.#clock.now();
    for (const g of this.#grants.values()) {
      if (g.applicant !== applicantId) continue;
      if (g.editingStaff !== actor.userId) continue;
      if (this.#grantActive(g, now)) return g;
    }
    return null;
  }

  importGrant(facts) {
    if (this.#grants.has(facts.id)) return this.#grants.get(facts.id);
    const grant = {
      grantId: facts.id,
      applicant: facts.applicant,
      editingStaff: facts.editingStaff,
      scope: [...facts.scope],
      from: facts.from,
      until: facts.until,
      versionId: facts.versionId ?? null,
      status: 'active',
      chainRoot: facts.id,
      supersededBy: null,
      revokedAt: null,
      reason: facts.reason ?? 'imported',
    };
    this.#grants.set(grant.grantId, grant);
    return grant;
  }

  issueGrant(actor, body) {
    this.#requireRole(actor, ['policy']);
    const { applicantId, editingStaff, scope, from, until, versionId } = body ?? {};
    if (!applicantId || !editingStaff || !Array.isArray(scope) || scope.length === 0) {
      throw errors.validation('授权必须包含申请人、值班员和至少一个字段范围');
    }
    if (!from || !until || Date.parse(from) >= Date.parse(until)) {
      throw errors.validation('授权时段非法（until 必须晚于 from）');
    }
    const version = versionId ? this.#policy.get(versionId) : this.#policy.get(this.#policy.effectiveVersionId(this.#clock.now()));
    for (const key of scope) this.#policy.field(version.versionId, key);
    const grant = {
      grantId: this.#newId('A'),
      applicant: applicantId,
      editingStaff,
      scope: [...new Set(scope)],
      from,
      until,
      versionId: version.versionId,
      status: 'active',
      chainRoot: null,
      supersededBy: null,
      revokedAt: null,
      reason: 'assisted-draft',
    };
    grant.chainRoot = grant.grantId;
    this.#grants.set(grant.grantId, grant);
    return this.#publicGrant(grant);
  }

  getGrant(actor, grantId) {
    this.#requireActor(actor);
    const grant = this.#getGrant(grantId);
    if (actor.role === 'applicant' && actor.userId !== grant.applicant) {
      throw errors.forbidden('GRANT_DENIED', '只能查看本人的协助授权');
    }
    if (actor.role === 'hotline' && actor.userId !== grant.editingStaff) {
      throw errors.forbidden('GRANT_DENIED', '只能查看本人持有的协助授权');
    }
    return this.#publicGrant(grant);
  }

  /** 换班交接：派生授权沿用原范围与剩余时段，授权范围不会因交班扩大。 */
  handover(actor, grantId, nextStaff) {
    this.#requireRole(actor, ['hotline', 'policy']);
    const grant = this.#getGrant(grantId);
    if (actor.role === 'hotline' && actor.userId !== grant.editingStaff) {
      throw errors.forbidden('GRANT_DENIED', '只能交接本人持有的授权');
    }
    if (!this.#grantActive(grant)) {
      throw errors.blocked('GRANT_INACTIVE', '授权已失效，不能交接');
    }
    if (!nextStaff || typeof nextStaff !== 'string') {
      throw errors.validation('需要指定接班值班员');
    }
    grant.status = 'superseded';
    grant.supersededBy = 'pending';
    const next = {
      grantId: this.#newId('A'),
      applicant: grant.applicant,
      editingStaff: nextStaff,
      scope: [...grant.scope],
      from: this.#clock.now(),
      until: grant.until,
      versionId: grant.versionId,
      status: 'active',
      chainRoot: grant.chainRoot,
      supersededBy: null,
      revokedAt: null,
      reason: `handover-from:${grant.grantId}`,
    };
    grant.supersededBy = next.grantId;
    this.#grants.set(next.grantId, next);
    return { previous: this.#publicGrant(grant), current: this.#publicGrant(next) };
  }

  /** 撤回授权：已录内容作为待核对草稿保留，进行中的热线联系立即失效。 */
  revokeGrant(actor, grantId, reason = 'applicant-revoked') {
    this.#requireActor(actor);
    const grant = this.#getGrant(grantId);
    if (actor.role === 'applicant' && actor.userId !== grant.applicant) {
      throw errors.forbidden('GRANT_DENIED', '只能撤回本人的协助授权');
    }
    if (!this.#isStaff(actor) && actor.userId !== grant.applicant) {
      throw errors.forbidden('GRANT_DENIED', '无权撤回该授权');
    }
    const at = this.#clock.now();
    const revoked = [];
    const revoke = (g) => {
      if (g.status === 'revoked') return;
      g.status = 'revoked';
      g.revokedAt = at;
      revoked.push(g.grantId);
      for (const child of this.#grants.values()) {
        if (child.chainRoot === g.chainRoot && child.status === 'active' && child.grantId !== g.grantId) {
          revoke(child);
        }
      }
    };
    revoke(grant);

    for (const rb of this.#readbacks.values()) {
      if (rb.status === 'delivered' && revoked.includes(rb.grantId)) {
        rb.status = 'terminated';
        rb.terminatedAt = at;
      }
    }
    for (const c of this.#cases.values()) {
      if (c.applicant !== grant.applicant) continue;
      if (!revoked.some((id) => c.usedGrants.includes(id))) continue;
      if (c.status === 'draft') c.status = 'pending-review';
      c.events.push({
        eventId: this.#newId('E'), kind: 'revoke-assistance', at,
        channel: actor.channel ?? (actor.role === 'applicant' ? 'web' : actor.role),
        actor: actor.userId, refs: [...revoked], reason,
      });
    }
    return { revokedGrants: revoked, at };
  }

  #publicGrant(g) {
    return {
      grantId: g.grantId,
      applicant: g.applicant,
      editingStaff: g.editingStaff,
      scope: [...g.scope],
      from: g.from,
      until: g.until,
      versionId: g.versionId,
      status: g.status,
      chainRoot: g.chainRoot,
      supersededBy: g.supersededBy,
      revokedAt: g.revokedAt,
      reason: g.reason,
    };
  }

  /**
   * 授权字段范围在指定版本下是否可访问。
   * 字段改作他用后，即使键名仍在旧授权范围内，也不能凭旧授权读取新用途回答。
   */
  #scopeAllows(grant, versionId, key) {
    if (grant.versionId === versionId) return grant.scope.includes(key);
    // 跨版本：只有在授权版本中能找到语义与采集目的均一致的字段才放行。
    // 改作他用的字段找不到同 (semantic, purpose) 的授权来源，自然被拒绝。
    const target = this.#policy.get(versionId);
    const old = this.#policy.get(grant.versionId);
    const newField = target.fields[key];
    if (!newField) return false;
    return grant.scope.some((scopedKey) => {
      const oldField = old.fields[scopedKey];
      return oldField &&
        oldField.semantic === newField.semantic &&
        oldField.purpose === newField.purpose;
    });
  }

  // ---------- 办件草稿 ----------

  openCase(actor, body = {}) {
    this.#requireActor(actor);
    const applicantId = actor.role === 'applicant' ? actor.userId : body.applicantId;
    if (!applicantId) throw errors.validation('需要申请人标识');
    if (this.#isStaff(actor) && actor.role !== 'counter' && actor.role !== 'hotline') {
      throw errors.forbidden('ROLE_DENIED', '政策人员不开办办件');
    }
    const versionId = body.versionId ?? this.#policy.effectiveVersionId(this.#clock.now());
    this.#policy.get(versionId);

    // 热线“重开一单”不得另起炉灶：同一申请人同一表单只返回既有草稿。
    const existing = [...this.#cases.values()].find(
      (c) => c.applicant === applicantId && c.status !== 'accepted' &&
        this.#sameForm(c.versionId, versionId),
    );
    if (existing) {
      return { case: this.#publicCase(existing), reopened: true };
    }

    const now = this.#clock.now();
    const c = {
      caseId: this.#newId('J'),
      applicant: applicantId,
      formFamily: this.#familyOf(versionId),
      versionId,
      revision: 0,
      status: 'draft',
      values: {},
      provenance: {},
      confirmations: [],
      // 换版时改用途/改声明字段的旧答案只留档给本人查询，不进入新版本数据。
      retainedAnswers: [],
      events: [],
      usedGrants: [],
      createdAt: now,
      updatedAt: now,
      acceptedAt: null,
      receiptId: null,
    };
    c.events.push({
      eventId: this.#newId('E'), kind: 'open', at: now,
      channel: actor.channel ?? actor.role, actor: actor.userId, versionId,
    });
    this.#cases.set(c.caseId, c);
    return { case: this.#publicCase(c), reopened: false };
  }

  #familyOf(versionId) {
    const v = this.#policy.get(versionId);
    return v.family ?? 'default';
  }

  #sameForm(v1, v2) {
    return this.#familyOf(v1) === this.#familyOf(v2);
  }

  #requireCaseAccess(actor, c) {
    this.#requireActor(actor);
    if (actor.role === 'applicant') {
      if (actor.userId !== c.applicant) {
        throw errors.forbidden('CASE_DENIED', '只能访问本人的办件');
      }
      return;
    }
    if (actor.role === 'counter') return; // 窗口按接件职责访问，私密字段另行过滤
    if (actor.role === 'hotline') {
      if (!this.activeGrantFor(actor, c.applicant, c.versionId)) {
        throw errors.forbidden('NO_ACTIVE_GRANT', '没有当前有效的协助授权');
      }
      return;
    }
    throw errors.forbidden('ROLE_DENIED', '该角色不能访问办件内容');
  }

  getCase(actor, caseId) {
    const c = this.#getCase(caseId);
    this.#requireCaseAccess(actor, c);
    return this.preview(actor, caseId);
  }

  /** 适用于渠道与当前数据的预览：内部说明不进本人视图，无授权字段对热线遮蔽。 */
  preview(actor, caseId) {
    const c = this.#getCase(caseId);
    this.#requireCaseAccess(actor, c);
    const version = this.#policy.get(c.versionId);
    const grant = actor.role === 'hotline'
      ? this.activeGrantFor(actor, c.applicant, c.versionId)
      : null;

    const fields = [];
    const blockers = this.#collectBlockers(c, version, { actor });
    for (const [key, field] of Object.entries(version.fields)) {
      // 内部说明只由窗口（服务人员）查看；申请人与热线录入台都看不到。
      if (field.visibility === 'staff' && actor.role !== 'counter') continue;
      const entry = {
        key,
        semantic: field.semantic,
        purpose: field.purpose,
        visibility: field.visibility,
        confirm: field.confirm,
        required: this.#policy.isRequired(field, c.values),
        applicable: this.#policy.isFieldApplicable(field, c.values),
        value: c.values[key] ?? null,
        confirmed: this.#isConfirmed(c, key, c.values[key]),
        editable: this.#canEdit(actor, c, field, grant),
      };
      if (field.visibility === 'staff') {
        entry.internalNote = field.internalNote;
      }
      // 未获私密授权的窗口工作人员不能读取任何回答值（含内部说明与私密回答）。
      if (actor.role === 'counter' && !actor.privateAccess) {
        entry.value = null;
        entry.masked = true;
        entry.editable = false;
      } else if (actor.role === 'hotline' && grant && !this.#scopeAllows(grant, c.versionId, key)) {
        entry.value = null;
        entry.masked = true;
        entry.editable = false;
      }
      fields.push(entry);
    }

    return {
      caseId: c.caseId,
      applicant: c.applicant,
      versionId: c.versionId,
      revision: c.revision,
      status: c.status,
      windowOpen: this.#policy.isAcceptable(c.versionId, this.#clock.now()),
      fields,
      blockers,
      grant: grant ? this.#publicGrant(grant) : null,
    };
  }

  #canEdit(actor, c, field, grant) {
    if (c.status === 'accepted') return false;
    if (actor.role === 'applicant') return field.visibility === 'applicant';
    if (actor.role === 'counter') return field.visibility === 'staff';
    if (actor.role === 'hotline') {
      if (field.visibility === 'staff') return false;
      return Boolean(grant) && this.#scopeAllows(grant, c.versionId, field.key);
    }
    return false;
  }

  patchFields(actor, caseId, body) {
    const c = this.#getCase(caseId);
    this.#requireCaseAccess(actor, c);
    return this.#withCaseLock(caseId, () => {
      if (c.status === 'accepted') {
        throw errors.conflict('CASE_ACCEPTED', '办件已受理，不能再修改');
      }
      const baseRevision = body?.baseRevision;
      if (!Number.isInteger(baseRevision)) {
        throw errors.validation('必须携带 baseRevision 以检测并发修改');
      }
      if (baseRevision !== c.revision) {
        throw errors.conflict(
          'REVISION_CONFLICT',
          '草稿已被其他人更新，热线旧稿不能覆盖申请人刚纠正的值',
          { baseRevision, currentRevision: c.revision },
        );
      }
      const changes = body?.changes;
      if (!Array.isArray(changes) || changes.length === 0) {
        throw errors.validation('changes 必须是非空数组');
      }
      const version = this.#policy.get(c.versionId);
      const grant = actor.role === 'hotline'
        ? this.activeGrantFor(actor, c.applicant, c.versionId)
        : null;
      const now = this.#clock.now();
      const applied = [];

      for (const change of changes) {
        const field = version.fields[change?.field];
        if (!field) throw errors.validation(`版本 ${c.versionId} 中不存在字段 ${change?.field}`);
        if (!this.#canEdit(actor, c, field, grant)) {
          throw errors.forbidden('FIELD_DENIED', `无权修改字段 ${field.key}`, { field: field.key });
        }
        const value = change.value === undefined ? null : change.value;
        c.values[field.key] = value;
        const mark = {
          at: now,
          by: actor.userId,
          role: actor.role,
          channel: actor.channel ?? actor.role,
          heard: false,
        };
        if (actor.role === 'hotline') {
          mark.heard = change.heard === true;
          mark.grantId = grant.grantId;
          if (!c.usedGrants.includes(grant.grantId)) c.usedGrants.push(grant.grantId);
        }
        c.provenance[field.key] = mark;
        c.events.push({
          eventId: this.#newId('E'), kind: 'edit', at: now,
          channel: mark.channel, actor: actor.userId,
          field: field.key, value, revision: c.revision + 1, heard: mark.heard,
        });
        applied.push({ field: field.key, value, heard: mark.heard });
      }
      c.revision += 1;
      c.updatedAt = now;
      if (c.status === 'pending-review' && actor.role === 'applicant') c.status = 'draft';
      return { revision: c.revision, applied, preview: this.preview(actor, caseId) };
    });
  }

  parkCase(actor, caseId, note) {
    const c = this.#getCase(caseId);
    this.#requireCaseAccess(actor, c);
    return this.#withCaseLock(caseId, () => {
      if (c.status === 'accepted') throw errors.conflict('CASE_ACCEPTED', '办件已受理');
      c.status = 'parked';
      const at = this.#clock.now();
      c.updatedAt = at;
      c.events.push({
        eventId: this.#newId('E'), kind: 'park', at,
        channel: actor.channel ?? actor.role, actor: actor.userId, note: note ?? null,
      });
      return this.#publicCase(c);
    });
  }

  history(actor, caseId) {
    const c = this.#getCase(caseId);
    this.#requireCaseAccess(actor, c);
    const redact = (event) => {
      if (actor.role !== 'applicant') return event;
      const version = this.#policy.get(c.versionId);
      const field = version.fields[event.field];
      if (field?.visibility === 'staff') {
        const { value, ...rest } = event;
        return { ...rest, redacted: true };
      }
      return event;
    };
    return {
      caseId: c.caseId,
      revision: c.revision,
      events: c.events.map(redact),
      provenance: Object.fromEntries(Object.entries(c.provenance).map(([k, v]) => [k, { ...v }])),
    };
  }

  /** 本人查询自己确认过的陈述；改作他用的旧答案只保留给本人查看。 */
  statements(actor, caseId) {
    const c = this.#getCase(caseId);
    this.#requireActor(actor);
    if (actor.role !== 'applicant' || actor.userId !== c.applicant) {
      throw errors.forbidden('CASE_DENIED', '只有申请人本人可以查询已确认陈述');
    }
    const currentVersion = this.#policy.get(c.versionId);
    const items = [];
    for (const conf of c.confirmations) {
      for (const item of conf.items) {
        const field = currentVersion.fields[item.key];
        items.push({
          field: item.key,
          semantic: item.semantic,
          purpose: item.purpose,
          value: item.value,
          confirmedAt: conf.at,
          channel: conf.channel,
          evidence: conf.evidence,
          versionId: conf.versionId,
          stillCurrent: field
            ? field.semantic === item.semantic && field.purpose === item.purpose
            : false,
          carriesCurrentRequired: false,
        });
      }
    }
    for (const it of items) {
      if (!it.stillCurrent) continue;
      const field = currentVersion.fields[it.key];
      it.carriesCurrentRequired = field?.confirm === true &&
        this.#isConfirmed(c, it.key, c.values[it.key]);
    }
    return {
      caseId: c.caseId,
      statements: items,
      // 改用途/改声明而未迁入新版本的旧答案，仅本人可查，且不能补足新必填确认。
      retainedAnswers: c.retainedAnswers.map((r) => ({ ...r })),
    };
  }

  // ---------- 确认与热线确认包 ----------

  #confirmationItems(c, version) {
    const items = [];
    for (const [key, field] of Object.entries(version.fields)) {
      if (field.visibility !== 'applicant' || !field.confirm) continue;
      if (!this.#policy.isFieldApplicable(field, c.values)) continue;
      items.push({
        key,
        semantic: field.semantic,
        purpose: field.purpose,
        value: c.values[key] ?? null,
        valueHash: hashObject(c.values[key] ?? null),
      });
    }
    return items;
  }

  #isConfirmed(c, key, value) {
    const latest = [...c.confirmations].reverse()
      .find((conf) => conf.versionId === c.versionId && conf.items.some((i) => i.key === key));
    if (!latest) return false;
    const item = latest.items.find((i) => i.key === key);
    return item.valueHash === hashObject(value ?? null);
  }

  #collectBlockers(c, version, ctx = {}) {
    const blockers = [];
    const now = this.#clock.now();
    if (!this.#policy.isAcceptable(c.versionId, now)) {
      blockers.push({
        code: 'TRANSITION_WINDOW_CLOSED',
        message: `版本 ${c.versionId} 的过渡受理窗口已失效`,
        action: 'migrate-or-park',
      });
    }
    for (const [key, field] of Object.entries(version.fields)) {
      if (field.visibility !== 'applicant') continue;
      if (!this.#policy.isFieldApplicable(field, c.values)) continue;
      const empty = c.values[key] === undefined || c.values[key] === null || c.values[key] === '';
      if (this.#policy.isRequired(field, c.values) && empty) {
        blockers.push({ code: 'MISSING_REQUIRED', field: key, message: `必填项 ${key} 尚未填写`, action: 'edit' });
      }
      // 必须由本人确认的字段为空时，确认无法成立，同样构成受理阻塞。
      if (field.confirm && empty) {
        blockers.push({
          code: this.#policy.isRequired(field, c.values) ? 'MISSING_REQUIRED' : 'CONFIRMATION_STALE',
          field: key,
          message: `须确认字段 ${key} 尚未作答，无法完成确认`,
          action: 'reconfirm',
        });
      }
      if (field.confirm && !empty && !this.#isConfirmed(c, key, c.values[key])) {
        blockers.push({ code: 'CONFIRMATION_STALE', field: key, message: `字段 ${key} 的内容尚未确认或已被修改`, action: 'reconfirm' });
      }
    }
    if (c.status === 'pending-review') {
      blockers.push({ code: 'PENDING_REVIEW', message: '授权撤回后草稿待本人核对', action: 'applicant-review' });
    }
    // 已生成但内容被改动的热线确认包：明确停在哪一项确认。
    for (const rb of this.#readbacks.values()) {
      if (rb.caseId !== c.caseId || rb.status !== 'delivered') continue;
      for (const item of rb.items) {
        if (item.valueHash !== hashObject(c.values[item.key] ?? null)) {
          blockers.push({
            code: 'CONFIRMATION_STALE',
            field: item.key,
            message: `确认包中的 ${item.key} 已与当前草稿不一致，需要重新确认或暂存`,
            action: 'reconfirm',
            readbackId: rb.readbackId,
          });
        }
      }
    }
    return blockers;
  }

  /** 网页渠道：本人直接确认当前预览（绑定修订号，值变更后旧确认自然失效）。 */
  confirmWeb(actor, caseId, body = {}) {
    const c = this.#getCase(caseId);
    this.#requireActor(actor);
    if (actor.role !== 'applicant' || actor.userId !== c.applicant) {
      throw errors.forbidden('CONFIRM_DENIED', '只有申请人本人可以确认');
    }
    if ((actor.channel ?? 'web') !== 'web') {
      throw errors.forbidden('CHANNEL_MISMATCH', '该接口仅受理网页直接确认');
    }
    return this.#withCaseLock(caseId, () => {
      if (c.status === 'accepted') throw errors.conflict('CASE_ACCEPTED', '办件已受理');
      if (body.revision !== c.revision) {
        throw errors.conflict('REVISION_CONFLICT', '预览修订号已过期，请按最新预览重新确认', {
          baseRevision: body.revision, currentRevision: c.revision,
        });
      }
      const version = this.#policy.get(c.versionId);
      const items = this.#confirmationItems(c, version);
      const missing = items.filter((i) => i.value === null || i.value === '');
      if (missing.length) {
        throw errors.blocked('CONFIRM_INCOMPLETE', '尚有必填确认项没有内容', { fields: missing.map((i) => i.key) });
      }
      return this.#recordConfirmation(c, {
        channel: 'web',
        at: this.#clock.now(),
        actor: actor.userId,
        items,
        evidence: { kind: 'web-preview', revision: c.revision, confirmedBy: actor.userId },
      });
    });
  }

  /** 热线录入台：只生成并交付确认包（readback），录入员标记已告知不能替代本人确认。 */
  createReadback(actor, caseId) {
    const c = this.#getCase(caseId);
    this.#requireRole(actor, ['hotline']);
    const grant = this.activeGrantFor(actor, c.applicant, c.versionId);
    if (!grant) throw errors.forbidden('NO_ACTIVE_GRANT', '没有当前有效的协助授权');
    return this.#withCaseLock(caseId, () => {
      if (c.status === 'accepted') throw errors.conflict('CASE_ACCEPTED', '办件已受理');
      const version = this.#policy.get(c.versionId);
      const items = this.#confirmationItems(c, version);
      const readback = {
        readbackId: this.#newId('RB'),
        caseId: c.caseId,
        applicant: c.applicant,
        grantId: grant.grantId,
        versionId: c.versionId,
        revision: c.revision,
        items,
        snapshotHash: hashObject({ versionId: c.versionId, revision: c.revision, items }),
        status: 'delivered',
        deliveredBy: actor.userId,
        deliveredAt: this.#clock.now(),
        terminatedAt: null,
      };
      this.#readbacks.set(readback.readbackId, readback);
      c.events.push({
        eventId: this.#newId('E'), kind: 'readback', at: readback.deliveredAt,
        channel: 'phone-desk', actor: actor.userId,
        ref: readback.readbackId, revision: c.revision,
      });
      return {
        readbackId: readback.readbackId,
        status: readback.status,
        note: 'readback 仅表示已向申请人读听，不构成确认；本人须在独立确认通道完成确认',
        revision: readback.revision,
        snapshotHash: readback.snapshotHash,
        items: items.map(({ valueHash, ...rest }) => rest),
      };
    });
  }

  /** 独立语音/确认通道：申请人看到或听到自己的确认包后给出确认。 */
  confirmIndependent(actor, caseId, body) {
    const c = this.#getCase(caseId);
    this.#requireActor(actor);
    if (actor.role !== 'applicant' || actor.userId !== c.applicant) {
      throw errors.forbidden('CONFIRM_DENIED', '独立确认通道仅接受申请人本人确认');
    }
    if ((actor.channel ?? 'independent-call') !== 'independent-call') {
      throw errors.forbidden('CHANNEL_MISMATCH', '该接口仅用于独立确认通道');
    }
    const readback = [...this.#readbacks.values()].find(
      (rb) => rb.readbackId === body?.readbackId && rb.caseId === caseId,
    );
    if (!readback) throw errors.notFound('确认包', body?.readbackId);
    return this.#withCaseLock(caseId, () => {
      if (c.status === 'accepted') throw errors.conflict('CASE_ACCEPTED', '办件已受理');
      if (readback.status === 'terminated') {
        throw errors.blocked(
          'CONTACT_TERMINATED',
          '授权已撤回，该热线联系不能再用于确认；请按最新预览重新确认或暂存',
          { action: 'reconfirm-or-park' },
        );
      }
      const stale = readback.items
        .filter((item) => item.valueHash !== hashObject(c.values[item.key] ?? null))
        .map((item) => item.key);
      if (stale.length) {
        throw errors.blocked(
          'CONFIRMATION_STALE',
          `确认包与当前草稿不一致，停在字段：${stale.join('、')}`,
          { fields: stale, action: 'reconfirm-or-park' },
        );
      }
      if (readback.revision !== c.revision) {
        throw errors.conflict('REVISION_CONFLICT', '草稿修订号已变化，请重新获取确认包', {
          readbackRevision: readback.revision, currentRevision: c.revision,
        });
      }
      readback.status = 'confirmed';
      const conf = this.#recordConfirmation(c, {
        channel: 'independent-call',
        at: this.#clock.now(),
        actor: actor.userId,
        items: readback.items,
        evidence: {
          kind: 'independent-confirmation-package',
          readbackId: readback.readbackId,
          snapshotHash: readback.snapshotHash,
          deliveredBy: readback.deliveredBy,
          deliveredAt: readback.deliveredAt,
          confirmedBy: actor.userId,
        },
      });
      c.events.push({
        eventId: this.#newId('E'), kind: 'confirm', at: conf.at,
        channel: 'independent-call', actor: actor.userId,
        ref: readback.readbackId, revision: c.revision,
      });
      return conf;
    });
  }

  #recordConfirmation(c, { channel, at, actor, items, evidence }) {
    const conf = {
      confirmationId: this.#newId('C'),
      versionId: c.versionId,
      revision: c.revision,
      channel,
      at,
      actor,
      items: items.map((i) => ({ ...i })),
      evidence,
    };
    c.confirmations.push(conf);
    c.events.push({
      eventId: this.#newId('E'), kind: 'confirm', at,
      channel, actor, revision: c.revision,
      fields: items.map((i) => i.key),
    });
    return {
      confirmationId: conf.confirmationId,
      versionId: conf.versionId,
      revision: conf.revision,
      channel: conf.channel,
      at: conf.at,
      evidence: conf.evidence,
      items: items.map(({ valueHash, ...rest }) => rest),
    };
  }

  listConfirmations(actor, caseId) {
    const c = this.#getCase(caseId);
    this.#requireCaseAccess(actor, c);
    return {
      caseId: caseId,
      confirmations: c.confirmations.map((conf) => ({
        confirmationId: conf.confirmationId,
        versionId: conf.versionId,
        revision: conf.revision,
        channel: conf.channel,
        at: conf.at,
        evidence: conf.evidence,
        fields: conf.items.map((i) => i.key),
      })),
    };
  }


  // ---------- 换版迁移 ----------

  /**
   * 迁移到新版本。只允许本人发起：热线不能为了操作简单把旧草稿统统升级。
   * 改名且含义不变的字段沿用值与确认；声明/适用对象/采集目的变化的字段，
   * 旧答案保留在历史中给本人查，但不迁入、不补足新必填项。
   */
  migrateCase(actor, caseId, body = {}) {
    const c = this.#getCase(caseId);
    this.#requireActor(actor);
    if (actor.role !== 'applicant' || actor.userId !== c.applicant) {
      throw errors.forbidden('MIGRATE_DENIED', '只有申请人本人可以选择换版；热线不得批量升级旧草稿');
    }
    const targetId = body.targetVersionId;
    if (!targetId) throw errors.validation('需要 targetVersionId');
    return this.#withCaseLock(caseId, () => {
      if (c.status === 'accepted') throw errors.conflict('CASE_ACCEPTED', '办件已受理');
      const target = this.#policy.get(targetId);
      if (!this.#policy.isAcceptable(targetId, this.#clock.now())) {
        throw errors.blocked('VERSION_NOT_OPEN', `版本 ${targetId} 当前不可受理`);
      }
      const source = this.#policy.get(c.versionId);
      const carry = target.carryover.filter((m) => source.fields[m.fromKey]);
      const oldValues = { ...c.values };
      const oldVersionId = c.versionId;
      const at0 = this.#clock.now();
      const nextValues = {};
      const carried = [];
      const retainedOnly = [];

      for (const mapping of carry) {
        if (!(mapping.fromKey in oldValues)) continue;
        nextValues[mapping.toKey] = oldValues[mapping.fromKey];
        carried.push({ from: mapping.fromKey, to: mapping.toKey, renamed: mapping.renamed });
      }
      for (const [key, value] of Object.entries(oldValues)) {
        const moved = carry.some((m) => m.fromKey === key);
        const oldField = source.fields[key];
        if (!moved && oldField?.visibility === 'applicant') {
          retainedOnly.push(key);
          // 旧答案留档给本人查询；其确认不能补足新版本必填项。
          c.retainedAnswers.push({
            field: key,
            semantic: oldField.semantic,
            purpose: oldField.purpose,
            value,
            fromVersion: oldVersionId,
            toVersion: targetId,
            reason: target.fields[key]
              ? 'semantic-or-purpose-changed'
              : 'field-removed-in-new-version',
            retainedAt: at0,
          });
        }
      }
      // staff 内部说明字段按键沿用（不涉及申请人确认）。
      for (const [key, field] of Object.entries(target.fields)) {
        if (field.visibility === 'staff' && key in oldValues && !(key in nextValues)) {
          nextValues[key] = oldValues[key];
        }
      }

      const at = this.#clock.now();
      c.versionId = targetId;
      c.values = nextValues;
      c.revision += 1;
      c.updatedAt = at;
      c.status = 'draft';
      c.provenance = Object.fromEntries(Object.entries(c.provenance).filter(([k]) => k in nextValues));
      c.events.push({
        eventId: this.#newId('E'), kind: 'migrate', at,
        channel: actor.channel ?? actor.role, actor: actor.userId,
        fromVersion: oldVersionId, toVersion: targetId,
        carried, retainedOnly, revision: c.revision,
      });
      // 含义不变字段的旧确认以“迁移沿用确认”形式挂到新版本。
      for (const conf of c.confirmations) {
        if (conf.versionId !== oldVersionId) continue;
        const items = [];
        for (const item of conf.items) {
          const mapping = carry.find((m) => m.fromKey === item.key);
          if (!mapping) continue;
          items.push({
            key: mapping.toKey,
            semantic: item.semantic,
            purpose: item.purpose,
            value: item.value,
            valueHash: hashObject(item.value ?? null),
          });
        }
        if (items.length) {
          c.confirmations.push({
            confirmationId: this.#newId('C'),
            versionId: targetId,
            revision: c.revision,
            channel: conf.channel,
            at,
            actor: conf.actor,
            items,
            evidence: {
              kind: 'migration-carried-confirmation',
              sourceConfirmation: conf.confirmationId,
              sourceVersion: oldVersionId,
              rule: 'semantic-and-purpose-unchanged',
            },
          });
        }
      }
      return {
        caseId: c.caseId,
        versionId: targetId,
        revision: c.revision,
        carried,
        retainedAnswersForApplicantOnly: retainedOnly,
        note: '采集目的或声明变化的旧答案仅保留给本人查询，不能替代新版本必填确认',
        preview: this.preview(actor, caseId),
      };
    });
  }

  // ---------- 受理与凭据 ----------

  #assertSubmittable(c) {
    const version = this.#policy.get(c.versionId);
    const blockers = this.#collectBlockers(c, version);
    if (blockers.length) {
      throw errors.blocked('SUBMIT_BLOCKED', '办件尚未满足受理条件', { blockers });
    }
    return version;
  }

  #confirmedSnapshot(c) {
    const version = this.#policy.get(c.versionId);
    const payload = { versionId: c.versionId, values: {} };
    for (const [key, field] of Object.entries(version.fields)) {
      if (field.visibility !== 'applicant' || !field.confirm) continue;
      if (!this.#policy.isFieldApplicable(field, c.values)) continue;
      payload.values[key] = c.values[key] ?? null;
    }
    return payload;
  }

  /**
   * 提交受理。受理编号只生成一次：
   * - 同一幂等键只返回同一回执；
   * - 内容与已受理版本一致时返回原回执；
   * - 重发不同内容时明确提示原件已经受理。
   */
  submit(actor, caseId, body = {}) {
    const c = this.#getCase(caseId);
    this.#requireActor(actor);
    if (actor.role === 'applicant' && actor.userId !== c.applicant) {
      throw errors.forbidden('CASE_DENIED', '只能提交本人的办件');
    }
    if (actor.role === 'hotline') {
      throw errors.forbidden('SUBMIT_DENIED', '热线录入员只有草稿填写权，没有提交权');
    }
    if (actor.role === 'policy') {
      throw errors.forbidden('SUBMIT_DENIED', '政策人员不能提交办件');
    }
    return this.#withCaseLock(caseId, () => {
      const idemKey = body.idempotencyKey ? `submit:${body.idempotencyKey}` : null;
      if (idemKey && this.#idempotency.has(idemKey)) {
        const receiptId = this.#idempotency.get(idemKey);
        return { duplicate: true, receipt: this.#receipts.get(receiptId) };
      }
      if (c.status === 'accepted') {
        const receipt = this.#receipts.get(c.receiptId);
        const same = receipt.contentHash === hashObject(this.#confirmedSnapshot(c));
        if (same) return { duplicate: true, receipt: this.#publicReceipt(receipt, actor) };
        throw errors.conflict(
          'ALREADY_ACCEPTED',
          `原件已受理（回执 ${receipt.receiptId}），不能以不同内容重发；请另开新办件或申请更正`,
          { originalReceipt: this.#publicReceipt(receipt, actor) },
        );
      }
      this.#assertSubmittable(c);
      const now = this.#clock.now();
      const snapshot = this.#confirmedSnapshot(c);
      const receipt = {
        receiptId: this.#newId('R'),
        caseId: c.caseId,
        applicant: c.applicant,
        versionId: c.versionId,
        acceptedAt: now,
        acceptedBy: actor.userId,
        channel: actor.channel ?? actor.role,
        contentHash: hashObject(snapshot),
        snapshot,
        confirmations: c.confirmations
          .filter((conf) => conf.versionId === c.versionId)
          .map((conf) => ({
            confirmationId: conf.confirmationId,
            channel: conf.channel,
            at: conf.at,
            evidence: conf.evidence,
            fields: conf.items.map((i) => i.key),
          })),
      };
      c.status = 'accepted';
      c.acceptedAt = now;
      c.receiptId = receipt.receiptId;
      this.#receipts.set(receipt.receiptId, receipt);
      if (idemKey) this.#idempotency.set(idemKey, receipt.receiptId);
      c.events.push({
        eventId: this.#newId('E'), kind: 'accept', at: now,
        channel: receipt.channel, actor: actor.userId,
        receiptId: receipt.receiptId, contentHash: receipt.contentHash,
      });
      return { duplicate: false, receipt: this.#publicReceipt(receipt, actor) };
    });
  }

  getReceipt(actor, receiptId) {
    this.#requireActor(actor);
    const receipt = this.#receipts.get(receiptId);
    if (!receipt) throw errors.notFound('受理回执', receiptId);
    if (actor.role === 'applicant' && actor.userId !== receipt.applicant) {
      throw errors.forbidden('RECEIPT_DENIED', '只能查看本人的受理回执');
    }
    return this.#publicReceipt(receipt, actor);
  }

  #publicReceipt(receipt, actor) {
    const base = {
      receiptId: receipt.receiptId,
      caseId: receipt.caseId,
      applicant: receipt.applicant,
      versionId: receipt.versionId,
      acceptedAt: receipt.acceptedAt,
      channel: receipt.channel,
      contentHash: receipt.contentHash,
      confirmations: receipt.confirmations,
    };
    // 申请人可查受理时确认的材料和凭据；未获私密授权的窗口只看到接件依据。
    if (actor?.role === 'counter' && !actor.privateAccess) {
      return { ...base, materials: null, note: '该账号未获私密回答读取授权' };
    }
    return { ...base, materials: receipt.snapshot };
  }

  /** 窗口接件：按版本与确认依据核验，未获授权不返回私密回答。 */
  counterIntake(actor, caseId) {
    this.#requireRole(actor, ['counter']);
    const c = this.#getCase(caseId);
    const preview = this.preview(actor, caseId);
    const receipt = c.receiptId ? this.#receipts.get(c.receiptId) : null;
    const basis = c.confirmations.map((conf) => ({
      confirmationId: conf.confirmationId,
      versionId: conf.versionId,
      channel: conf.channel,
      at: conf.at,
      evidence: conf.evidence,
      fields: conf.items.map((i) => i.key),
    }));
    return {
      caseId: c.caseId,
      status: c.status,
      versionId: c.versionId,
      revision: c.revision,
      windowOpen: this.#policy.isAcceptable(c.versionId, this.#clock.now()),
      preview,
      confirmationBasis: basis,
      receipt: receipt ? this.#publicReceipt(receipt, actor) : null,
      privateAccess: actor.privateAccess === true,
    };
  }

  #publicCase(c) {
    return {
      caseId: c.caseId,
      applicant: c.applicant,
      versionId: c.versionId,
      revision: c.revision,
      status: c.status,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      receiptId: c.receiptId,
    };
  }
}
