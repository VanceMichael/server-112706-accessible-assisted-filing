import { createHash } from 'node:crypto';
import { errors } from './errors.mjs';

/**
 * 政策层：表单版本发布、字段语义与换版规则。
 *
 * 字段事实（沿用资料约定）：
 * - semantic：业务含义，purpose：采集目的；两者同时不变才视为“改名且含义不变”。
 * - visibility=staff 的内部说明只对服务人员可见，不进入本人预览与确认包。
 * - confirm=true 表示该字段提交前必须由申请人本人确认。
 */

export function normalizeField(key, raw = {}) {
  if (typeof key !== 'string' || !key) throw errors.validation(`非法字段名：${String(key)}`);
  const field = {
    key,
    semantic: raw.semantic ?? key,
    purpose: raw.purpose ?? 'general',
    visibility: raw.visibility === 'staff' ? 'staff' : 'applicant',
    confirm: raw.confirm === true,
    required: raw.required === true,
    internalNote: typeof raw.internalNote === 'string' ? raw.internalNote : null,
  };
  // 内部字段不可能要求申请人确认。
  if (field.visibility === 'staff' && field.confirm) field.confirm = false;
  if (typeof raw.visibleWhen === 'object' && raw.visibleWhen) field.visibleWhen = { ...raw.visibleWhen };
  if (typeof raw.requiredWhen === 'object' && raw.requiredWhen) field.requiredWhen = { ...raw.requiredWhen };
  return field;
}

/** 把资料入口中的一条“表单版本”事实适配为可发布的版本定义。 */
export function versionFromArchive(id, facts) {
  const fields = {};
  for (const [key, raw] of Object.entries(facts.fields ?? {})) {
    fields[key] = normalizeField(key, raw);
  }
  return {
    versionId: id,
    opens: facts.opens ?? null,
    lastSubmitAt: facts.lastSubmitAt ?? null,
    fields,
    sourceFacts: { ...facts },
  };
}

function sameMeaning(a, b) {
  return Boolean(a && b) && a.semantic === b.semantic && a.purpose === b.purpose;
}

/**
 * 计算相邻版本的字段沿用映射。只有语义与采集目的均未改变的字段可沿用先前确认。
 * 改名（键不同但含义相同）的字段也会被纳入 carryover。
 */
export function buildCarryover(previous, current) {
  const carry = [];
  for (const [newKey, newField] of Object.entries(current.fields)) {
    let match = null;
    if (previous.fields[newKey] && sameMeaning(previous.fields[newKey], newField)) {
      match = newKey;
    } else {
      for (const [oldKey, oldField] of Object.entries(previous.fields)) {
        if (sameMeaning(oldField, newField)) { match = oldKey; break; }
      }
    }
    if (match) {
      carry.push({
        fromKey: match,
        toKey: newKey,
        renamed: match !== newKey,
        semantic: newField.semantic,
        purpose: newField.purpose,
      });
    }
  }
  return carry;
}

export class PolicyService {
  #versions = new Map();
  #order = [];

  publish(version) {
    const v = {
      versionId: String(version.versionId),
      opens: version.opens ?? null,
      lastSubmitAt: version.lastSubmitAt ?? null,
      publishedAt: version.publishedAt ?? null,
      fields: {},
      sourceFacts: version.sourceFacts ? { ...version.sourceFacts } : undefined,
    };
    if (!v.versionId) throw errors.validation('版本编号不能为空');
    for (const [key, raw] of Object.entries(version.fields ?? {})) {
      v.fields[key] = normalizeField(key, raw);
    }
    const previous = this.#order.length
      ? this.#versions.get(this.#order[this.#order.length - 1])
      : null;
    v.carryover = previous ? buildCarryover(previous, v) : [];
    if (!this.#versions.has(v.versionId)) this.#order.push(v.versionId);
    this.#versions.set(v.versionId, v);
    this.#order.sort((a, b) => {
      const ta = this.#versions.get(a).opens ?? '';
      const tb = this.#versions.get(b).opens ?? '';
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
    return this.get(v.versionId);
  }

  get(versionId) {
    const v = this.#versions.get(versionId);
    if (!v) throw errors.notFound('表单版本', versionId);
    return v;
  }

  has(versionId) {
    return this.#versions.has(versionId);
  }

  list() {
    return this.#order.map((id) => this.get(id));
  }

  currentVersionId() {
    if (!this.#order.length) throw errors.blocked('NO_POLICY', '尚未发布任何表单版本');
    return this.#order[this.#order.length - 1];
  }

  /** 给定时刻已启用的最新版本（用于新办件默认选版）。 */
  effectiveVersionId(now) {
    const open = this.#order.filter((id) => {
      const v = this.#versions.get(id);
      return !v.opens || now >= v.opens;
    });
    if (!open.length) throw errors.blocked('NO_POLICY', '当前时刻没有已启用的表单版本');
    return open[open.length - 1];
  }

  /** 版本在给定时刻是否仍可受理：已启用且未到排他受理界限。 */
  isAcceptable(versionId, now) {
    const v = this.get(versionId);
    if (v.opens && now < v.opens) return false;
    if (v.lastSubmitAt && now >= v.lastSubmitAt) return false;
    return true;
  }

  field(versionId, key) {
    const v = this.get(versionId);
    const field = v.fields[key];
    if (!field) throw errors.validation(`版本 ${versionId} 中不存在字段 ${key}`);
    return field;
  }

  /** 条件字段是否对当前数据生效。 */
  isFieldApplicable(field, values) {
    const cond = field.visibleWhen ?? field.requiredWhen;
    if (!cond) return true;
    const current = values[cond.field];
    if (Array.isArray(cond.in)) return cond.in.includes(current);
    if ('equals' in cond) return current === cond.equals;
    return true;
  }

  isRequired(field, values) {
    if (!field.required && !field.requiredWhen) return false;
    if (field.requiredWhen) {
      const cond = field.requiredWhen;
      const current = values[cond.field];
      if (Array.isArray(cond.in)) return cond.in.includes(current);
      if ('equals' in cond) return current === cond.equals;
    }
    if (!this.isFieldApplicable(field, values)) return false;
    return field.required === true;
  }

  /** 找到旧版本中与新版本字段含义相同（含改名）的字段键。 */
  carryoverFor(versionId, key) {
    const v = this.get(versionId);
    return v.carryover.find((c) => c.toKey === key) ?? null;
  }

  /**
   * 旧字段在新版本中是否改作他用（语义或采集目的变化）。
   * 用于阻止协助人员凭旧字段授权读取新用途回答。
   */
  findChangedKey(versionId, oldKey) {
    const v = this.get(versionId);
    const direct = v.fields[oldKey];
    if (!direct) return null;
    const carried = v.carryover.find((c) => c.fromKey === oldKey && c.toKey === oldKey);
    return carried ? null : direct;
  }
}

export function hashObject(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
