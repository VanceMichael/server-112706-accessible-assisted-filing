# 后台办理接口

面向网页（web）、热线录入台（phone-desk）、独立确认通道（independent-call）和窗口（counter）
的统一办理后台。无第三方依赖，基于 Node.js 内置 `node:http` 实现，内存态存储。

## 启动

```sh
npm start                 # 默认端口 8080
PORT=8090 npm start
npm test                  # 运行全部测试（含 HTTP 集成测试）
```

启动时从 `data/form-register.json` 引导表单版本 V1/V2 与协助授权，沿用资料中的
`semantic`（业务含义）、`purpose`（采集目的）、`visibility`、`confirm` 约定。

## 身份与渠道（请求头，演示用，不含真实认证）

| 头 | 取值 | 说明 |
| --- | --- | --- |
| `X-Actor-Id` | 任意字符串 | 办理人标识，缺失返回 401 |
| `X-Actor-Role` | `applicant` / `hotline` / `counter` / `policy` | 办理角色 |
| `X-Channel` | `web` / `phone-desk` / `independent-call` / `counter` | 当前渠道 |
| `X-Private-Access` | `true` | 仅窗口有效；未携带时窗口读不到任何回答值 |
| `Idempotency-Key` | 任意字符串 | 提交受理的幂等键，跨通道重发只生成一次受理编号 |

## 端点

### 政策版本

- `GET /versions`、`GET /versions/:id`：查询版本与字段（含换版沿用映射 `carryover`）。
- `POST /versions`：政策人员发布版本。只有 `semantic` 与 `purpose` 同时不变的字段
  才能在换版时沿用确认；改名（键不同、含义相同）允许沿用。

### 协助授权

- `POST /grants`：政策人员签发，必须带字段范围 `scope` 与有效时段 `from/until`。
- `GET /grants/:id`：申请人或持权值班员查看本人相关授权。
- `POST /grants/:id/handover`：换班交接。派生授权沿用原字段范围，时段只截短不延长，
  授权范围不会因交班扩大；交班后原值班员立即失去访问权。
- `POST /grants/:id/revoke`：申请人撤回。已录内容转为待核对草稿（`pending-review`），
  进行中的热线联系（readback）被终止，不能再读取新信息或用于确认。

### 办件与草稿

- `POST /cases`：开办。热线对同一申请人重开只返回既有草稿（`reopened:true`），
  不会另起一单、不会丢网页已填信息。
- `GET /cases/:id`：按渠道与授权过滤的预览。
  - `visibility=staff` 的内部说明只对窗口可见，申请人与热线看不到；
  - 热线对授权范围外字段只看到 `masked:true`；改作新用途的字段即使键名相同也遮蔽；
  - 窗口未带 `X-Private-Access: true` 时所有回答值遮蔽，只保留接件核验所需结构。
- `PATCH /cases/:id`：修改字段，必须携带 `baseRevision`。修订号过期返回
  409 `REVISION_CONFLICT`，热线旧稿不会无声覆盖申请人刚纠正的值。
  热线修改可带 `heard:true` 标明“听到的回答”，并记录所用授权。
- `POST /cases/:id/park`：暂存（申请人在确认受阻时可选择暂存而非重新确认）。
- `POST /cases/:id/migrate`：仅申请人本人可换版。热线无权升级旧草稿。
- `GET /cases/:id/history`：操作与字段来源轨迹（申请人视图脱敏内部字段值）。
- `GET /cases/:id/statements`：仅本人查询已确认陈述与留档旧答案（`retainedAnswers`）。
- `GET /cases/:id/confirmations`：确认记录与证据。

### 确认（分渠道证据）

- `POST /cases/:id/confirmations/web`：网页本人直接确认当前预览，绑定修订号。
- `POST /cases/:id/readbacks`：热线生成确认包并读听。返回体明确说明
  “readback 不构成确认”，录入员标记已告知不能替代本人确认。
- `POST /cases/:id/confirmations/independent`：申请人在独立确认通道看到/听到确认包后确认。
  确认包已被改动时返回 422 并明确停在哪个字段；授权撤回后的确认包返回 `CONTACT_TERMINATED`。

### 受理与凭据

- `POST /cases/:id/submit`：申请人或被授权窗口可提交；热线、政策人员提交被拒（403）。
  - 同一 `Idempotency-Key` 永远返回同一回执；
  - 内容与已受理版本一致时返回原回执（`duplicate:true`）；
  - 重发不同内容返回 409 `ALREADY_ACCEPTED`，明确提示原件已经受理；
  - 受理后办件冻结，任何修改返回 `CASE_ACCEPTED`。
- `GET /receipts/:id`：申请人查受理时确认的材料与凭据；窗口按私密授权决定是否含 `materials`。
- `POST /cases/:id/counter-intake`：窗口按版本与确认依据接件。

## 关键领域规则

1. **换版沿用**：`semantic + purpose` 均不变才沿用确认（含改名）。改变可选声明、适用对象
   或采集目的时，旧答案进入 `retainedAnswers` 仅本人可查，确认不能补足新必填项。
2. **授权边界**：限定字段范围与时段；换班不扩权；撤回即终止联系并保留待核对草稿。
3. **并发控制**：办件级互斥锁 + 修订号乐观锁，保证并发编辑不发生静默覆盖。
4. **过渡窗口**：`lastSubmitAt` 为排他界限。窗口失效或本人改动关键回答时，预览的
   `blockers` 明确列出停在哪一项确认，由本人选择重新确认或暂存；旧版仍受理时
   尊重电话里刚读听的承诺，不强制升级。
5. **确认证据**：网页确认绑定预览修订号；热线确认必须经独立通道的确认包，
   readback 只是交付动作，两类证据在回执中分别留存。
