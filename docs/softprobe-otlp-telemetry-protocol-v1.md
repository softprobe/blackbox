# SoftProbe 统一 OTLP 业务遥测协议规范（`softprobe.telemetry.v1` · 冻结版 v3.1）

- **状态**：**已冻结（双方一致 `APPROVE`）** — Codex `gpt-6.3-astra` Round 13 独立终审 **0 P0 / 0 P1**（[codex-protocol-review-r13-out.md](file:///Users/dongzq/.gemini/antigravity/brain/e6d20769-9f4d-4a02-9dcc-c0fec1329a13/scratch/codex-protocol-review-r13-out.md)），可按 §5.6 顺序直接落地编码与 G1–G16 真下游验收
- **覆盖仓库**：`sp-agent-java`（及 OBI / TS / Python SDK）、`thelake`、`blackbox`（Rust 网关/MCP/用例提升 + `explorer` UI + 承接自归档 `softprobe/explorer` 的 `manifests/` 生成器）、`meerkat`（狐獴）、`backend`（Arex 录放边界、转发与授权录制存储）
- **代码实证基线**：`thelake@393ee13`（及 Blackbox 当前锁定的 `81b9bbf`）、`blackbox@3aefdfc`、`meerkat@725576c`、`backend@ac9ab2ef8`、`sp-agent-java`（`main@9b27ebae5` + O1 `afd42e991` + O2 `472d1cc70`）、归档源 `explorer@3e04d6a`（GitHub `isArchived=true`）、`opentelemetry-sdk-trace-1.63.0` 字节码、DuckDB 2.0.0 实测。

---

## 0. v3.1 范围划界与 R11/R12 收口说明

| 类别 | 明确界定 |
|---|---|
| **In Scope（v1 全部交付）** | 1. 全部 26 项已 `APPROVE` 的 `softprobe.telemetry.v1` 线协议、PB 级冷热物理分离、单套插桩（112/112 模块分类）、入湖归一化、8 键 TraceQL 三段路由、MQ 三分支、字段级 8 态载荷模型、独立录制/观测传输身份与物理基础列 `ingest_provenance`、权威分权回放/观测谓词（含 `session_summary_aggregate.sql` 对齐）、4 项往返不变量、狐獴两阶段子依赖归因与双修订运行时契约、归档 `explorer` manifest 迁入 `blackbox`；<br>2. **代码层老格式线协议与读端兼容**：老 Agent 将载荷写在 `Span Attributes`（15 键 / 8 HTTP 别名）入湖无损归一化入 `Span Events` + HTTP 物理列；老 SemConv 键（`db.system`/`db.operation`/`rpc.system`）读端兼容；老格式录制（`sp.obs.mode` 缺省或 `"legacy"`、纯 `SpMocker.tags` 回放证据、`sp_target_req`/`resp` 属性与直接 Event Target 双形态）及逐侧 4 态 `decodeStrict` 严格解码；<br>3. **Fail-Closed 洁净目录启动预检（§1.4）**：按物理 Catalog/Schema 作用域（覆盖单工作区与多工作区共享物理 Catalog）拒绝静默挂接任何含未升级/历史污染 Schema 的旧 DuckLake 目录、旧 `promotion_specs` 保留列冲突、或缺少修订列的旧版狐獴 Lake 表/Parquet。 |
| **Out of Scope（明确划出 v1）** | 不支持对未合预览分支（`blackbox@3aefdfc` + `thelake@81b9bbf` + `backend@ac9ab2ef8` + `meerkat@725576c`）预写的存量脏 Parquet / 旧 Mongo 桥接历史投影 / 预物化 PG `session_summary` / 预物化狐獴 PG 分析表执行**零停机原地滚动热迁移与历史数据逐行清洗**（对应 R11 全部 7 条热迁移阻塞：旧版 `blackbox@3aefdfc` 停机丢缓冲、预物化 `session_summary` 清洗、预升级 Meerkat API 冷填充竞态、`incidents` 墓碑主键复用、`analytics_jobs` 状态约束迁移、历史成功基线与混合币种清洗、共享 Catalog 既有冲突列热改名）。已有研发/测试环境按 §5.6 清库重建切入，由 §1.4 启动预检 Fail-Closed 兜底。 |

---

## 1. 核心架构铁律、精确边界与洁净启盘契约

### 1.1 冷热物理分离与真实查询路径矩阵
`thelake.traces` 表将 `attributes`、`events`、`http_request_body`、`http_response_body` 存为**独立 Parquet 列**（`thelake/src/sql/schema/traces.sql:13-26`）：
- **铁律**：观测行的 `Span Attributes` 严格只放短元数据/低基数索引标签（禁止存正文、Headers JSON、SQL 原文）；**所有大载荷一律通过标准 `Span Events` 传输**。
- **端到端查询路径矩阵（按源码实证，显式标注冷路径例外）**：

| 查询路径 | 读 `attributes` | 读 `events` | 读 `http_*_body` | 类别与本规范保障 |
|---|---:|---:|---:|---|
| 常规 Tempo 搜索摘要（`trace_search_summary_scan.sql`） | 是（极轻标签） | **否** | **否** | **普通元数据查询：0 字节读载荷** |
| 无过滤 Tempo 摘要（`trace_unfiltered_summary_scan.sql`） | 是（极轻标签） | **否** | **否** | **普通元数据查询：0 字节读载荷** |
| 会话摘要聚合（`session_summary_aggregate.sql`） | 隔离谓词 | **否** | **否** | **普通元数据查询：0 字节读载荷 + 全量对齐 §1.2 `isObservationVisible`** |
| Tag 名/值发现与自动补全（`tag_index` + 兜底） | 元数据索引 | **否** | **否** | **普通元数据查询：写/读双向 `PayloadPolicy` 过滤 + 禁扫 `events`** |
| 狐獴子依赖归因查询（§5.4） | 是（或晋升列） | **否** | **否** | **普通元数据查询：0 字节读载荷** |
| TraceQL 显式冷正文搜索（8 个 HTTP 正文别名） | 是 | **否** | **是（按需）** | **显式冷路径例外**：仅当查询显式引用正文别名时动态投影物理列（含否定正则遵守抑制保护） |
| TraceQL `instrumentation_scope` 全扫描（`trace_scan.sql`） | 是 | **是** | **否** | **显式冷路径例外**：现有完整扫描路径 |
| 单条 Trace / 无时间窗 Session 详情（`trace_lookup_scan.sql`、`/v1/traces/{id}`） | 是 | 是（单条） | 否 | 定向详情查询 |
| 带时间窗 Session 详情（`compile.rs:501-513`，`meerkat-api` 主路径） | 是 | 是（单会话定向投影载荷/正文与头省略/抑制状态） | 是（单条） | 定向单会话详情查询（普通元数据查询仍 0 读 `events`） |
| 狐獴 Worker 入口 & API 样本查询（`source.rs`、`blackbox_client.rs:962-1014`） | 是 | **否** | 是（晚物化候选） | **先窄条件筛 `(trace_id, span_id)` 候选，再回表取 `http_*_body`** |

### 1.2 双层隔离契约、可信物理来源列 `ingest_provenance` 与权威分权回放谓词
1. **Layer 1 · Agent 导出通道隔离与保留标签命名空间**：
   - `OtelSdkRuntime`（发往 `OTEL_EXPORTER_OTLP_*_ENDPOINT`）与 `RecordingTracerRuntime` / `ArexReplayComparisonSink`（发往 `sp.api.url + "/v1/traces"`）为完全独立的 OTel SDK 实例、队列与导出器；
   - **0 条** `sp.rec.*`、`sp.internal.*`、`sp.obs.mode`、Java `@class`/Base64 Mocker 或 Arex 回放流量（含无 `replayId` 和异步回调）进入观测导出器；
   - 保留键过滤覆盖观测端**全部信号（Traces、Logs、Metrics）及用户配置的 Resource Attributes**；
   - **Agent 保留回放/观测标签命名空间**：在 Agent 可配置录制标签（`-Dsp.tags.*`、`ConfigService` / `Config`）及所有 tag enricher（`MockUtils`）中**强制保留并剥离（记 WARN）**全部 13 个回放与观测控制键（大小写不敏感）：`record_replay_id`、`sp_replay_id`、`sp.replay.id`、`sp.replay_id`、`sp.record.replay_id`、`sp.rec.replay_id`、`record_environment`、`sp_record_environment`、`sp.record.environment`、`sp.rec.env`、`sp.mode`、`sp_mode`、`sp.obs.mode`。
2. **Layer 2 · 端到端可信物理来源列 `ingest_provenance`（二态洁净模型）与录制不变量**：
   - **入湖基础设施独占物理基础列 `thelake.traces.ingest_provenance VARCHAR NOT NULL`**：
     - 永久将 `ingest_provenance` 加入 `thelake` 的 `reserved_telemetry_column_names(TelemetryTable::Traces)`（`src/promotion.rs`），禁止任何自定义 Promotion 声明、覆写或触碰该列；
     - 严格由受认证入湖网关赋值并直接持久化至物理基础列，**彻底免疫调用方伪造**（任何来自 OTLP Span/Resource Attributes 或自定义 Promotion 的同名键一律剥离忽略；`resource_attributes['softprobe.telemetry.schema']` **仅作线格式提示，严禁参与可信来源或录制资格判定**）：
       - **`AUTHORIZED_RECORDING`**：仅由独立受信任录制入湖路由（如 `/v1/traces/recording`）+ 独立录制作用域凭据授予，且 Backend 中**唯独** `ThelakeMockerRepositoryProvider` 持有该身份；
       - **`OBSERVATION`**：所有普通观测 OTLP 流量、Backend `BlackboxOtlpTraceForwarder` 以及 **`OtlpGenericTraceForwarder`（含主导出器 `AgentTracesOtelExporter` 及其直连 TheLake 回退路径）** 一律只得此身份（主导出器不可用时绝不借用录制路由或录制凭据）；
     - 任何未携带有效录制作用域凭据访问录制路由的请求一律返回显式 HTTP 401/403 非 2xx（绝不静默降级返回 200）。
   - **Backend 上游录制资格前置**：`OtlpReceiverService` 在按属性判定 `isRecV1`/`isLegacy` **之前**先校验受信任的录制入湖资格——未获录制资格的 OTLP 调用方即便携带 `sp_category_type` 或 `sp.rec.*` 也**严禁**进入 `SpMocker` 录制转换与录制存储；
   - **落盘录制行判别列唯一权威与 `QUALIFY_DEDUP` 前置资格过滤**：
     - **仅 `AUTHORIZED_RECORDING` 允许填充录制行判别列 `record_category` 及 `mocker-v1.yaml` 定义的全部 12 个录制专属晋升列**（`record_category`、`record_operation`、`record_id`、`record_environment`、`record_version`、`record_creation_time`、`mocker_id`、`record_replay_id`、`record_transaction_id`、`record_expiration_time`、`update_time`、`record_ghost`）；对 `OBSERVATION` 行一律前置剥离 `sp_category_type`/`sp.category.type` 并强制全部 12 列为物理 `NULL`；
     - **`MockerLakeSql` 强制录制资格契约（必须在 `QUALIFY_DEDUP` 之前在 `WHERE` 子句执行，防观测行在去重中挤掉真实录制行）**：
       ```sql
       WHERE record_category IS NOT NULL
         AND ingest_provenance = 'AUTHORIZED_RECORDING'
       ```
   - **非授权观测入口保护**：显式拒收携带 `sp.rec.*`/`sp.internal.*` 的非法 Span；**彻底跳过** `normalize_dotted_mocker_attrs`（绝不改写 `sp.mode`）与 `sync_target_attributes_and_events`（绝不由 `sp_target_*` 合成或覆写规范观测 Event）；
   - **`AuthorizedRecording` 不可变无损原则**：完全跳过观测侧截断与观测侧 `attributes` 剥离，保持 Arex `Target`（无论存 `sp_target_req`/`resp` 还是存 `http.request`/`http.response` Event）**100% 原始编码字节无损**（旧 Target 同步严禁重包、转码或覆写授权录制 Event 中已编码的 Target 字节）。
3. **权威分权的回放与观测可见性谓词 + 无碰撞持久化编码**：
   ```text
   // 1) 权威生产者级回放证据（不含用户可配置 SpMocker.tags）
   hasAuthoritativeReplayEvidence =
       mocker.recordEnvironment == 2
       OR mocker.replayId 非空
       OR 有损转换/键名改写前的原始顶层 OTLP Span Attribute 或 Resource Attribute 命中：
          - 回放 ID 非空（record_replay_id | sp_replay_id | sp.replay.id | sp.replay_id | sp.record.replay_id | sp.rec.replay_id）
          - 回放环境 == 2（record_environment | sp_record_environment | sp.record.environment | sp.rec.env）
          - 回放模式（大小写不敏感去空白）IN ('replay', 'full-replay')（sp.mode | sp_mode）
       [TheLake（含 session_summary_aggregate.sql、tag_index、Tempo、Session）、Meerkat、Explorer 读端统一查顶层 Span/Resource 属性及可用晋升列]

   // 2) 纯 Tag 级回放证据（兼容老格式录制，受可配置标签冲突门禁约束）
   hasTagReplayEvidence =
       SpMocker.tags 中任意键命中上述全部 12 个回放 ID / 回放环境==2 / 回放模式 IN ('replay', 'full-replay') 规则

   // 谓词 A · Backend 录制侧回放归类（严禁受 sp.obs.mode 或可配置 tags 篡改）
   isReplayArtifact = hasAuthoritativeReplayEvidence

   // 谓词 B · 全链路观测可见性（Fail-Closed；统一接入 TheLake session_summary/tag_index/Tempo/Session、Meerkat 与 Explorer）
   isObservationVisible =
       NOT (hasAuthoritativeReplayEvidence OR hasTagReplayEvidence)
       AND (sp.obs.mode 缺省 OR sp.obs.mode == 'legacy')
   ```
   - **冲突裁决与无碰撞持久化不变量**：
     1. **`sp.rec.v1` 或 `sp.obs.mode ∈ {"direct_obs", "obs_disabled"}` 录制**：若 `!hasAuthoritativeReplayEvidence && hasTagReplayEvidence`，**一律 Fail-Closed 拒收**（`OtlpReceiverService` 抛 `SpanValidationException` / `AgentWorkingService` 拒收返回 `false`）；
     2. **合法非回放 `direct_obs` / `obs_disabled` 录制（无冲突 tag）**：`isReplayArtifact == false`（正常执行假名化、暂停/失效门禁、审计与 `SpanRelation` 索引），且 `isObservationVisible == false`；
     3. **老格式录制（`sp.obs.mode` 缺省或 `"legacy"`）若 `!hasAuthoritativeReplayEvidence && hasTagReplayEvidence`**：
        - 录制侧 `isReplayArtifact == false`（绝不授予假名化/暂停/`SpanRelation` 豁免）；
        - 观测转发严格拦截（`isObservationVisible == false`）；
        - **`ThelakeMockerRepositoryProvider.toSpan` 无碰撞持久化编码**：对仅来自 `SpMocker.tags` 的老格式回放证据，**排他性地仅向顶层 Span 属性发射受保护点号键 `sp.mode = "replay"`**（若原 tag 中 `sp.mode`/`sp_mode` 值为 `"full-replay"` 则保留 `"full-replay"`），**严禁发射 `sp.replay.id` 或 `sp.record.environment`**，所有原始 tag 原样保留在 `sp_tags_json`。强制保证真实 Blackbox 归一化 → 晋升 → 落盘 → `MockerRowMapper` 回读后四项往返不变量恒成立（无论属性顺序）：
          ```text
          hydrated.recordEnvironment == original.recordEnvironment
          hydrated.replayId          == original.replayId
          isReplayArtifact(hydrated) == isReplayArtifact(original)
          isObservationVisible       == false
          ```

### 1.3 单套插桩与全量模块分类
- `sp-agent-java` 只维护现有这一套插桩，112 个 SPI 模块在 `NoApiModuleClassificationGuardTest` 中全量穷举分类（42 个纯 Arex 回放虚拟化模块在无 Arex 后端时不织入、不注册 `EntryReplayer`/`ReplayDriver`，70 个跨进程 I/O + 日志 + 线程透传模块统一复用）。

### 1.4 洁净目录启动预检与代码层老格式兼容契约
1. **Fail-Closed 洁净目录启动预检（物理 Catalog/Schema 作用域，防误挂未清理旧库）**：
   - **TheLake / Blackbox 预检**：在初始化全新物理 Catalog/Schema 并创建 `traces` 表时，按物理表作用域（与 `promotion_specs` 同目录控制元数据作用域，覆盖单工作区独立 Catalog 与多工作区共享物理 Catalog）原子写入协议版本标记 `softprobe_schema_version = 'telemetry.v1'`。启动或挂载已存在 `traces` 表的物理 Catalog/Schema 时执行原子预检；若发现以下任一情形，**一律 Fail-Closed 拒绝启动/激活**并输出明确错误提示要求使用全新目录或清库初始化：
     1. 物理 Catalog/Schema 缺少 `softprobe_schema_version = 'telemetry.v1'` 控制标记（即便旧目录恰好曾有同名自定义列且已删 `promotion_specs` 记录也一律拒挂）；
     2. 物理表 `traces` 缺少物理基础列 `ingest_provenance`（或其类型非 `VARCHAR` 或允许 `NULL`）；
     3. 该物理元数据 Schema 下的 `promotion_specs`（**无论 `status = 'active'` 还是 `'inactive'`**）中存在任何指向 `ingest_provenance` 或其他 `reserved_telemetry_column_names(Traces)` 保留列的自定义晋升声明；
     4. 物理表 `traces` 中已存在任何 `ingest_provenance IS NULL` 或取值不在 `{'AUTHORIZED_RECORDING', 'OBSERVATION'}` 集合内的行。
   - **Meerkat 预检**：全新初始化 `meerkat_biz_events` 与 `meerkat_biz_event_keys`（DuckLake 与本地 Parquet）及 PG 派生表时写入 `meerkat_protocol_version = 'telemetry.v1'` 标记；启动挂载已有库/目录时校验该标记及 `materialization_rev BIGINT NOT NULL`、`is_deleted BOOLEAN NOT NULL` 基础列，缺标记或缺列的旧表/旧 Parquet 分区一律 **Fail-Closed 拒绝启动**（要求清库初始化）。
2. **代码层老格式线协议兼容**：
   - **旧 Agent 属性形态载荷**：旧 Agent 仍将 HTTP/DB/RPC/MQ 正文或 Headers 写在 `Span Attributes`（覆盖 §4.1.A 全部 15 键及 8 个 HTTP 别名）时，经 TheLake Step 3 无损归一化迁入规范 `Span Events` + HTTP 物理列并彻底清理 `attributes`；读端同步保留 `db.system` / `db.operation` / `rpc.system` 回退。
   - **老格式 Arex 录制与双形态 Target**：Backend 完整保留 `sp.obs.mode` 缺省/`"legacy"` 老录制、纯 `SpMocker.tags` 回放编码（§1.2）以及 `sp_target_req`/`sp_target_resp` 与直接 Event Target 两种持久化形态。
3. **逐侧 4 态 Target 严格解码契约（修正 `MockerTargetCodec.java:43-49`）**：
   对经 `MockerLakeSql` 回读的 `AUTHORIZED_RECORDING` 行，分别对请求侧与响应侧独立归类并执行严格解码：

   | 编码态 | 语义与判定 | Backend 录制回读（`MockerRowMapper`）强制行为 |
   |---|---|---|
   | **`ABSENT`** | 合法缺失 Target（无 `sp_target_req`/`resp` 属性、无 Target Event 且对应物理正文列为 `NULL`，对齐 Agent `reqPresent=false` / `respPresent=false`） | 保持 **`null`** 并跳过解码（绝不报错、绝不伪造空对象） |
   | **`DEDICATED_ATTR`** | 存在 `sp_target_req` / `sp_target_resp` 属性 | 严格解码该专用属性（`decodeStrict`） |
   | **`DIRECT_EVENT_COLUMN`** | 无专用属性，Event / 物理正文列直接存原始编码 Target 字节 | 严格解码该持久化编码串（`decodeStrict`） |
   | **`UNKNOWN_OR_AMBIGUOUS`** | 存在非空数据但不符合上述任一可识别形态 | **显式抛出录制兼容失败异常** |

   - **严格解码铁律**：对 `DEDICATED_ATTR` 与 `DIRECT_EVENT_COLUMN`，任何解密、解压或反序列化失败（含底层 `decodeInline(...) == null`）**一律显式抛出录制兼容错误**，严禁静默替换为 `new Target()`；合法编码的真实空 `Target`（`targetCodec.encode(new Target())`）正常解码并保真回读。

---

## 2. 公共标识、版本、会话与不透明明文规范

| 字段 | 位置 | OTLP 线类型 | TheLake 落盘与读端规范 |
|---|---|---|---|
| `service.name` | Resource Attribute | `string` | **必填** → `service_name` 列 |
| `service.version` | Resource Attribute | `string` | 推荐必填 → `release` 晋升列 |
| `deployment.environment.name` | Resource Attribute | `string` | 可选 → `environment` 晋升列 |
| `softprobe.telemetry.schema` | Resource Attribute | `string` | 固定 `"softprobe.telemetry.v1"`，**仅作线格式提示（绝不作为可信来源或录制权限判别依据）**；Agent 合并完用户 Resource 配置后及升级后 Backend 均写入 |
| `ingest_provenance` | `thelake.traces` 物理基础列 | `VARCHAR NOT NULL`（入湖基础设施独占） | 严格二态 `AUTHORIZED_RECORDING \| OBSERVATION`；永久列入 `reserved_telemetry_column_names(Traces)`，由受认证网关赋值，严禁被调用方属性或自定义 Promotion 覆盖 |
| `trace_id` / `span_id` / `parent_span_id` | Span 原生字段 | `bytes` (16B / 8B) | 严禁全零；TheLake / JSON 详情统一转为 32/16 位小写 hex；入口冻结同一 `trace_id` 串联全树与日志 |
| `session.id` | Span & Log Attribute | `string` | **SoftProbe 服务端互操作契约**（注明：OTel 上游归入 client-side 规范）。<br>**全 5 仓唯一语法**：可打印非空白 ASCII `0x21..=0x7E`，`1..=128` 字节（`thelake` `span.rs` + `log.rs` + `meerkat` `blackbox_client.rs:666-677` + `sp-agent-java` 共享同一语法与优先级）。<br>**全量传播**：来源 `baggage sp.session.id` > `X-Session-Id` / `sp-session-id`；`SpRecV1Emitter` 自动传播至所有入口 Span、所有出站子 Span（含异步回调，保留显式 `(traceId, spanId, parentSpanId)` 重载）及 `OtelLogBridge` 关联日志 |
| `StatusCode` + `error.type` | Span Status + Attribute | `enum` + `string` | `SERVER`/`CONSUMER`/`INTERNAL`：`>= 500` 或未捕获异常置 `ERROR`，`>= 400` 或异常写 `error.type`；`CLIENT`/`PRODUCER`：`>= 400` 或异常置 `ERROR` 并写 `error.type` |
| **规范载荷字符串不透明性** | 规范 Event 载荷 & HTTP 物理列 | `string` | **采集脱敏后的规范载荷字符串严格不透明**：<br>1. `thelake`（`any_value.rs`、`api/mapping.rs`）对 OTLP 原生 `StringValue` **严禁剥离 `sp.json:` / `sp-json:` 前缀**（仅当内部对非字符串 `ArrayValue`/`KvlistValue` 使用无碰撞结构化标记时才解包）；<br>2. `blackbox`（`mocker.rs`、`semantic_actions.rs`）、`meerkat`（`otlp_span.rs`）与 `explorer` **严禁对 `CanonicalEvent`/`PhysicalColumn` 做去前缀、`.trim()`、解 `HttpResponseWrapper` 壳或猜测式 Base64 解码**——上述兼容变换仅允许作用于显式识别的 `LegacyMockerTarget`/`LegacyAttribute` 来源。 |
| Event `bool`/`int64` 属性 | Span Event Attribute | `bool` / `int64` | TheLake 入湖将 Event 属性存为字符串 Map（`"true"`、`"0"`），所有 TS/Rust 读端必须同时兼容原生 JSON 类型与字符串形态 |

---

## 3. 分协议线协议规范（SemConv、基数、三层预算与字段级 8 态载荷模型）

> **标准与扩展显式声明**：以下短元数据键对齐 OTel 最新官方 SemConv；`http.request`/`http.response`、`db.query`、`rpc.request`/`rpc.response`、`messaging.message` Span Events（含将 SQL 放入 Event）为基于标准 OTLP 的 SoftProbe v1 载荷扩展。

### 3.1 分协议完整字段、基数与时间戳

| 协议 | Span Kind | 规范 `Span Attributes`（短元数据 + OTLP 类型） | 规范 `Span Events`（事件名、基数、时间戳与键） |
|---|---|---|---|
| **HTTP** | 入口 `SERVER`<br>出站 `CLIENT` | `http.request.method` (`string`), `url.path` (`string`), `http.route` (`string`, 入口), `url.full` (`string`, 出站脱敏), `server.address` (`string`), `server.port` (`int64`), `http.response.status_code` (`int64`), `session.id` (`string`), `error.type` (`string`) | • **`http.request`**（`0..1`，时间=请求开始）：`http.request.body` (`string`, 明文非 Base64)、`http.request.headers` (`string`, 合法 JSON)<br>• **`http.response`**（`0..1`，时间=响应完成）：`http.response.body` (`string`, 明文非 Wrapper 壳)、`http.response.headers` (`string`, 合法 JSON)<br>*GET 不把 query 伪造为 body；Body 与 Headers 省略键独立（§3.2）* |
| **DB & Search** | 出站 `CLIENT` | **`db.system.name`** (`string`, 主写；读端兼容 `db.system`)、`db.operation.name` (`string`, 读端兼容 `db.operation`)、`db.namespace` (`string`), `db.collection.name` (`string`), `session.id` (`string`), `error.type` (`string`) | • **`db.query`**（`0..1`，时间=查询开始）：`db.query.text` (`string`, 有界 SQL/命令) |
| **Redis / Cache** | 出站 `CLIENT` | **`db.system.name`** (`"redis"`), `db.operation.name` (`string`), `session.id` (`string`), `error.type` (`string`) | • **`db.query`**（`0..1`，时间=命令开始）：`db.query.text` (`string`, 有界命令+Key 摘要) |
| **RPC**<br>*(Dubbo/SOFA/gRPC/Thrift/Armeria)* | 入口 `SERVER`<br>出站 `CLIENT` | **`rpc.system.name`** (`string`, 读端兼容 `rpc.system`), `rpc.method` (`string`, 全限定方法名), `rpc.service` (`string`, 可选兼容), `server.address` (`string`), `server.port` (`int64`), `session.id` (`string`), `error.type` (`string`) | • **`rpc.request`**（`0..1`，时间=调用开始）：`rpc.request.body` (`string`, 有界明文)<br>• **`rpc.response`**（`0..1`，时间=调用结束）：`rpc.response.body` (`string`, 有界明文) |
| **MQ**<br>*(Kafka/RocketMQ/RabbitMQ/JMS/IBM MQ/OMS)* | 生产 `PRODUCER`<br>消费 `CONSUMER` | `messaging.system` (`string`), `messaging.operation.name` (`string`, 如 `publish`/`process`), **`messaging.operation.type`** (`string`, 保留 `send`/`receive`/`process`/`settle`), `messaging.destination.name` (`string`), `messaging.message.id` (`string`, 单条), `messaging.batch.message_count` (`int64`, 原始总条数), `messaging.batch.omitted_body_count` (`int64`, 省略条数, 仅 >0 时存在), `messaging.message.delivery_attempt` (`int64`, 驱动提供时), `session.id` (`string`), `error.type` (`string`) | • **`messaging.message`**（**硬上限 `0..64` 次**，留 `>= 64` 槽给非载荷 Event 以守住 OTel SDK 1.63.0 默认 `128` Event 上限；时间=消息入队/处理时间，缺省取 Span 开始时间）：`messaging.message.body` (`string`)；批量附 `messaging.message.index` (`int64`, 0-based) 与 `messaging.message.id` (`string`, 可选)。<br>*消费/确认失败置 `StatusCode.ERROR` + `error.type`；TheLake `event_attribute` 默认首匹配 `index=0`* |
| **定时任务** | 入口 `INTERNAL` | Span Name = 稳定任务名，`code.function.name` (`string`), `session.id` (`string`), `error.type` (`string`) | 可选（无强制正文 Event） |
| **Logs** | OTLP `/v1/logs` | `trace_id`, `span_id`, `session.id`（可用时）, `severity_number`, `severity_text`, `service.name`, `service.version` | `body` (`string`) — **合并正文+异常文本后执行最终 UTF-8 字节安全截断 `<= 32,768 B`** |

> **非 HTTP 入口覆盖**：在无 Arex 后端（`observeOnly`）模式下，Dubbo (Alibaba / Apache v2 / v3) Provider、SOFA Provider、gRPC Server、Armeria Server 及 Kafka / RocketMQ / RabbitMQ / JMS Consumer 必须建立 `observeOnly` 上下文并正常发射 `SERVER`/`CONSUMER` 入口 Span 及载荷 Event（同时仍彻底屏蔽 Arex 回放/403/503 拒流与录制）。

### 3.2 非载荷硬上界、最终准入预算与字段级 8 态载荷模型

1. **统一配置与非载荷硬上界（合并 O1/O2 唯一实现 `ObservePayloadPolicy`）**：
   - 配置优先级：`-Dsp.observe.body.max.bytes` > `SP_OBSERVE_BODY_MAX_BYTES` > 远程 `Config.get()` > 内嵌 `sp.agent.conf`。
   - **非载荷字段硬上界**：`spanName <= 256 B`，`statusDescription <= 1,024 B`，单个元数据 Attribute 值 `<= 1,024 B`，单 Span 元数据 Attribute 数 `<= 64`。
2. **三层载荷预算 + 提交前最终准入计算**：
   - 单正文上限 `perBodyCap`：默认 **`65,536 B` (64 KiB)**，硬顶 **`524,288 B` (512 KiB)**，`0` = 关闭全部正文与 Headers 采集（**强制**写 Span Attribute `payload.capture="disabled"`）；
   - 单侧 Headers JSON 上限：固定 **`16,384 B` (16 KiB)**；当 `perBodyCap > 0` 且 `sp.observe.headers.enabled == false` 时关闭 Headers 采集（**强制**在 HTTP Span 上写 Span Attribute `payload.headers.capture="disabled"`）；
   - 逻辑聚合上限 `spanPayloadBudget = min(2 * perBodyCap + 32,768, queueMaxRecordBytes / 2)`；
   - **提交前最终可用载荷预算**：
     ```text
     availablePayloadBytes = max(0, actualQueueRecordLimit - estimatedBoundedMetadataBytes - eventEnvelopeBytes - safetyMargin)
     effectivePayloadBudget = min(spanPayloadBudget, availablePayloadBytes)
     ```
   - 超出 `effectivePayloadBudget` 时按确定性策略降级载荷（Headers 占专有 `<= 16 KiB/侧` 槽；请求/响应 Body 50/50 均分且未用额度滚给另一侧；MQ 批量按 `index = 0..63` 顺序分配至预算耗尽），**保证在队列容量充足时单 Span 尺寸绝不触发 `FairTelemetryQueue` 拒收**（另独立测试队列高负载背压与 `ShadedAgentHttpSenderProvider` 4 MiB 未压缩请求上限）。
3. **强制处理顺序（先脱敏、后计费与截断）**：
   - **Step 1**：跳过二进制/流式 `Content-Type`，按真实字符集解码（UTF-8/GBK/GB18030）或限长 gunzip（损坏/截断 gzip 直接省略，严禁乱码）；
   - **Step 2**：单趟 $O(n)$ 脱敏（JSON 递归键、XML 敏感标签、Headers、URL 凭据与敏感 query 参数）。若结构化 JSON/XML 畸形或截断于键/值中间导致无法安全脱敏，**安全省略不可信尾部或整段正文并标 `payload.omitted_reason="redaction_error"`**（若仅 Headers 脱敏失败则标 **`payload.headers.omitted_reason="redaction_error"`**，绝不影响同 Event 正文），严禁泄漏明文密钥，严禁把 Headers JSON 截成非法 JSON；
   - **Step 3**：在脱敏后的文本上执行最终 UTF-8 字节边界截断与 `effectivePayloadBudget` 核销。
4. **字段级 8 态无歧义载荷状态机（同时适用于 Agent 观测导出与 Backend 观测投影；所有状态/抑制键严禁进入 `tag_index`，但 `payload.capture` / `payload.headers.capture` 保留在 `traces.attributes` 并与 Event 级正文/Headers 省略键一并透传至全部详情投影）**：

| 载荷状态 | 规范表示（Agent 与 Backend 观测投影统一；HTTP 正文与 Headers 严格独立） |
|---|---|
| **无正文**（如无体 GET / 204） | 不写 body 键（无 headers 且无任何省略键时不发该 Event） |
| **显式空正文（`""`）** | 发射对应 Event 且 `body = ""` |
| **全局关闭采集 / 策略禁止明文**（Agent `perBodyCap == 0`、Backend `includeHttpBodies == false`、Backend 加密或 `pseudonymResidual == true` 禁明文展示） | **0 个观测明文载荷 Event** + **必填（REQUIRED）** Span Attribute `payload.capture = "disabled"`（配置关闭）或 `payload.capture = "policy_suppressed"`（策略禁明文）；对所有观测读端、晋升与 OBI helper 合并具有**最高抑制优先级**（授权录制底层 Target 字节保持无损不变） |
| **独立关闭 Headers 采集**（`sp.observe.headers.enabled == false`） | HTTP Event 不写 `http.*.headers` + **必填（REQUIRED）** Span Attribute `payload.headers.capture = "disabled"`（仅阻断双侧 Headers 回退，不影响 Body 采集） |
| **单侧正文省略**（二进制 / 解压失败 / 脱敏不可信 / 预算耗尽 / 策略抑制） | Event 不写 body 键 + **`payload.omitted_reason = "binary" \| "decode_error" \| "redaction_error" \| "budget_exceeded" \| "policy_suppressed"`**（**仅作用于该 Event 的正文/主载荷，绝不抑制同 Event 上合法保留的 HTTP Headers**） |
| **单侧 HTTP Headers 省略**（预算不足 2B / 脱敏失败 / 单侧策略抑制） | Event 不写该侧 `http.*.headers` 键 + **`payload.headers.omitted_reason = "budget_exceeded" \| "redaction_error" \| "policy_suppressed"`**（**仅作用于该侧 HTTP Headers，绝不抑制同 Event 上合法保留的 Body 或另一侧 Headers**） |
| **预算或后端尺寸截断** | 写 UTF-8 完整前缀 + `payload.truncated = true` |
| **命中脱敏** | 写脱敏后文本 + `payload.redacted = true` |

---

## 4. TheLake 入湖归一化、索引防护与 TraceQL 三段路由

### 4.1 观测 Span 八步无损入湖生命周期

#### A. 严格执行顺序（仅作用于 `IngestProvenance::Observation`；`AuthorizedRecording` 走 §4.1.B）
- **入湖前来源门禁（Blackbox `otlp_bridge.rs`）**：先依据 §1.2 受信任录制路由与独立凭据判定 `IngestProvenance`（`AuthorizedRecording` / `Observation`），并显式传入嵌入式 TheLake 持久化至物理基础列 `ingest_provenance`（严格忽略任何调用方同名属性）。对 `Observation`：**完全跳过** `normalize_dotted_mocker_attrs`（严禁改写 `sp.mode`）与 `sync_target_attributes_and_events`（严禁由 `sp_target_*` 合成或覆写规范观测 Event）；显式拒收携带 `sp.rec.*`/`sp.internal.*` 的非法 Span。
1. **原始 OTLP 解码防 OOM 上限（区分原始解码上限与归一化后规范上限）**：
   - **原始解码上限（防恶意/失控第三方 OOM）**：最大原始 attributes `512`、最大原始 events `256`、单原始属性值上限 `1 MiB`（超限安全 UTF-8 截断并记 `payload.truncated=true`；**不在此步把合法的 `512 KiB Body + 16 KiB Headers` HTTP Event 或 `65..200` 条待归约 MQ Event 提前粗暴截死**）；
2. **解析 `session_id` 与 baggage**（保留从 `http.request.headers` 恢复 `sp.session.id` 与跨 Span 关联，对齐 `span.rs:742-800` 与 `correlation.rs:343-371`）；
3. **前置剥离未授权旧 Target 与录制类目 + 字段级独立存在性优先合并 + 归一化后规范上限收口**：
   - **前置剥离未授权旧 Target 与录制判别键（严格早于 Step 5 Promotion！）**：对 `Observation` Span，立刻从 `span.attributes` 中剥离全部 6 个未授权旧 Target 属性（`sp_target_request_json`、`sp_target_response_json`、`sp.target.request.json`、`sp.target.response.json`、`sp_target_req`、`sp_target_resp`）以及录制类目判别键（`sp_category_type`、`sp.category.type`），确保观测行绝不参与录制回读或旧 Target 晋升（同时保留 `span.attributes` 上的回放排除属性供 `isObservationVisible` 判定）；
   - **四路独立存在性与抑制优先铁律（全 5 仓读/写端 + OBI helper 合并统一；HTTP `request.body`、`request.headers`、`response.body`、`response.headers` 及 DB/RPC/MQ 载荷各自独立判定）**：
     - **Body / 主载荷字段（HTTP req/resp body、DB query、RPC req/resp、MQ body）**：
       1. Span 携带 `payload.capture IN ("disabled", "policy_suppressed")` → 解析为受抑制 `None`（绝不展示密文，绝不回退低优先属性、晋升或 OBI helper）；
       2. 对应规范 Event 携带非空 **`payload.omitted_reason`** → 解析为受抑制 `None`（阻断一切低优先来源与 OBI helper 回退；**绝不影响同 Event 的 Headers**）；
       3. 规范 Event 中**显式出现**该正文键（含显式空串 `""`） → 直接胜出；
       4. 否则真正缺席（`None`）且无上述抑制/省略 → 才允许按优先级从低优先来源填充（短键 `.body` 优于 `.body.content`/`_body`/`sp.http.*.body`）；
     - **HTTP Headers 字段（`http.request.headers` 与 `http.response.headers` 各自独立判定）**：
       1. Span 携带 `payload.capture IN ("disabled", "policy_suppressed")` → 解析为受抑制 `None`；
       2. Span 携带 **`payload.headers.capture = "disabled"`** → 双侧 Headers 解析为受抑制 `None`（不影响 Body）；
       3. 同侧 `http.request`/`http.response` Event 携带非空 **`payload.headers.omitted_reason`** → **仅该侧** Headers 解析为受抑制 `None`（阻断一切低优先来源与 OBI helper 回退；**绝不影响同 Event 的 Body 或另一侧 Headers**）；
       4. 同侧规范 Event 中显式出现该侧 headers 键 → 直接胜出；
       5. 否则真正缺席（`None`）且无上述抑制/省略 → 才允许按优先级从低优先来源填充；
     - 同协议多个重复 Event 按出现顺序逐字段合并，并分别保留 `truncated`/`redacted`/`omitted_reason`/`headers.omitted_reason` 状态；
   - **全协议映射表（覆盖全部 15 个载荷键及别名，含 §4.1.C 共享 8 键 HTTP 正文别名表）**：
     - HTTP 请求（4 别名 + Headers）：`http.request.body` / `http.request.body.content` / `http.request_body` / `sp.http.request.body` / `http.request.headers` → `http.request` Event；
     - HTTP 响应（4 别名 + Headers）：`http.response.body` / `http.response.body.content` / `http.response_body` / `sp.http.response.body` / `http.response.headers` → `http.response` Event；
     - DB/Redis：`db.query.text` / `db.statement` → `db.query` Event；
     - RPC：`rpc.request.body` → `rpc.request` Event；`rpc.response.body` → `rpc.response` Event；
     - MQ：`messaging.message.body` → `messaging.message` Event；
   - **归一化后观测规范上限（独立强制执行，与生产者契约 100% 匹配）**：
     1. **MQ Event 独立基数硬限（`<= 64`）、完整入站互斥三分支与替换语义**：
        - **正文存在性定义**：`messaging.message` Event 显式携带 `messaging.message.body` 键即计为**存在**（含显式空串 `""`）；不含 `messaging.message.body` 的仅元数据 Event 计为**省略**；
        - **在任何基数裁剪之前**，基于**完整入站 `messaging.message` Event 列表与原始批次属性**，执行严格互斥三分支：
          - **分支 0 · 合规单条 MQ Span（免除批诊断）**：入站 `messaging.message` Event 数 `<= 1`，且 `messaging.batch.message_count` 缺省（或 `== 1`）、`messaging.message.index` 缺省（或 `== 0`）、`messaging.batch.omitted_body_count` 缺省（或 `== 0`）。不做批裁剪、不累增批元数据异常计数。
          - **分支 A · 严格合法批量 MQ Span（Batch Case A）**：非分支 0，且**全部 4 项条件在完整入站批次上同时成立**（注：缺省可选的上游 `existing_omitted` **不破坏**分支 A）：
            1. `messaging.batch.message_count`（`total`）存在且为整数 `total >= 1`；
            2. **每一条入站** `messaging.message` Event 均携带合法整数 `messaging.message.index` 且 `0 <= index < total`；
            3. **所有入站** `messaging.message.index` 两两互异（含即将被丢弃的尾部条目）；
            4. `incoming_mq_events.len() <= total`。
            → 按 `index` 升序保留前 `64` 条 Event；在完成接收端单 Span 聚合预算裁剪之后，精确结算（`0` 异常计数）：
            ```text
            final_omitted = total_message_count.saturating_sub(distinct_retained_message_indices_with_body)
            ```
          - **分支 B · 其他所有批量 MQ 输入（Batch Case B = Batch 且 `NOT Case A`）**：涵盖缺失必填 `total`、矛盾 `total < incoming_mq_events.len()`、任一入站 Event（含被丢弃尾部）索引缺失/非法/越界或重复。
            → **一律累增诊断计数 `thelake_ingest_mq_batch_metadata_anomaly_total`**（不拒收整条 Span）；按到达顺序保留前 `64` 条 Event；作为原始总量无法还原时的确定性兜底结算，在完成接收端单 Span 聚合预算裁剪之后全程采用 **`i64` 饱和算术（钳位至 `0..=i64::MAX`）**：
            ```text
            prior_omitted = max(existing_omitted.unwrap_or(0).max(0), incoming_metadata_only_events)
            final_omitted = prior_omitted
                .saturating_add(newly_removed_present_bodies)
                .saturating_add(newly_omitted_retained_bodies)
            ```
            其中 `incoming_metadata_only_events` 为完整入站批次中不含 `messaging.message.body` 的 Event 总数，`newly_removed_present_bodies` **仅**计入被丢弃且原本携带 `messaging.message.body` 的 Event 数（被丢弃的仅元数据 Event 计 `0`），`newly_omitted_retained_bodies` 计入保留 Event 中因接收端预算裁剪被剥离正文的数量。
        - **显式替换语义（防残留过期正值）**：
          ```text
          if final_omitted > 0:
              set/replace messaging.batch.omitted_body_count = final_omitted
          else:
              remove messaging.batch.omitted_body_count
          ```
     2. **总 Event 数上限（`<= 128`）**：合并合成后若总 Event 数 `> 128`，优先保留全部规范载荷 Event（`<= 6 + 64`），按逆序尾部淘汰非规范诊断 Event 至总计 `<= 128` 并累增 `thelake_ingest_evicted_non_canonical_events_total`；
     3. **载荷字节上限（与生产者最大合法 HTTP Event 精确对齐）**：
        - 单属性值默认上限：**`524,288 B` (512 KiB)**（可配至 `1 MiB`）；
        - 单 HTTP Event 总载荷默认上限：**`557,056 B` (544 KiB = 512 KiB Body + 16 KiB Headers + 16 KiB 元数据余量)**（确保生产者 `512 KiB Body + 16 KiB Headers` 100% 无损通过）；
        - 单 Span 聚合观测载荷默认上限：**`1,114,112 B`（~1.06 MiB = 2 × 544 KiB）**（可配至 `2 MiB`）；
        - 单 Span attributes 数量上限：`256`；
        - **Headers 超限安全缩减**：缩减 `http.*.headers` 时必须按 JSON 键值对逐条重建合法闭合 JSON 对象；若剩余预算不足 2 字节（连 `{}` 都无法保留），则整段省略该侧 Headers 并仅写入 **`payload.headers.omitted_reason = "budget_exceeded"`**（**绝不**写正文级 `payload.omitted_reason`，从而完整保留同 Event 正文），严禁截成非法 JSON；
4. **填充内存 HTTP 物理字段**：按 Step 3 四路独立解析结果填入 `span.http_request_body`、`http_request_headers`、`http_response_body`、`http_response_headers`（显式 `""` 保留为 `Some("")`，独立省略或抑制的字段为 `None`）；
5. **以规范载荷状态与 `IngestProvenance` 为唯一权威执行 `softprobe.promotion.v1` 提取 & 激活前置兼容守卫**：
   - **省略、抑制、未授权 Target 与录制判别列四重权威铁律**：
     1. 任何自定义 `from: attribute` 晋升规则若指向 **15 个规范载荷键/别名**之一，必须经 Step 3 四路独立规范状态解析（受抑制或省略时强制返回 `Ok(None)`/`NULL`）；
     2. 集中式 `PayloadPolicy` 直接拒绝全部 **6 个未授权旧 Target 源键**（`sp_target_request_json`、`sp_target_response_json`、`sp.target.request.json`、`sp.target.response.json`、`sp_target_req`、`sp_target_resp`）的观测晋升，无论自定义目标列名是什么一律落物理 `NULL`；
     3. **观测行禁止填充全部 12 个 `mocker-v1` 录制专属晋升列**（含 `record_category`、`record_operation`、`record_id`、`record_environment`、`record_version`、`record_creation_time`、`mocker_id`、`record_replay_id`、`record_transaction_id`、`record_expiration_time`、`update_time`、`record_ghost`）：对 `IngestProvenance::Observation`，无论 manifest 映射或用户属性为何，一律强制返回 `Ok(None)` 落物理 `NULL`；
   - **关闭 Arrow 同名属性兜底（`thelake/src/storage/schema/arrow.rs:414-432`）**：对 manifest 托管的晋升列与基础设施列 `ingest_provenance`，凡提取阶段显式返回 `None` 或属受保护基础列，**禁止回退读取同名用户 `attributes[col_name]`**；
   - **可空遥测晋升全面软失败**：非 JSON、截断 JSON、缺失路径、以及合法 JSON 但类型不匹配（`promotion_value_type_mismatch`）一律返回 `Ok(None)`（`NULL` + 诊断计数），严禁整批写失败；
   - **激活前物理 Schema 与自定义晋升兼容性硬校验**：执行 DDL/激活前先 `DESCRIBE` 校验物理列类型与可空性，且严禁任何自定义晋升声明 `reserved_telemetry_column_names(Traces)`（含 `ingest_provenance`），冲突显式拒收（HTTP 409/422）并保留旧 manifest（不写缓存）；按 spec 族合并保留兼容的工作区自定义晋升（修正 `promotion_specs_deactivate.sql:1-6`）；
6. **全别名无条件清理 `span.attributes`**：在 Step 3–5 确认规范目标已落位（或按显式抑制/省略决策处理）后，一次性移除全部 15 个载荷 attribute 键及别名（6 个未授权旧 Target 与 `sp_category_type`/`sp.category.type` 已在 Step 3 前置清除）；同时**保留** `payload.capture` 与 `payload.headers.capture`（以及回放排除属性）在 `span.attributes` 中供所有详情读端与可见性谓词识别（由 §4.2 `PayloadPolicy` 阻止抑制键进入 `tag_index`）；
7. **提交前准备派生写入**：基于 §1.2 `isObservationVisible` 与 §4.2 `PayloadPolicy` 在内存中构建 `tag_index`、`tag_value_index` 与 `session_summary_dirty` 的待提交写入。此阶段严禁向 PostgreSQL 发布任何可见派生状态；
8. **持久化 DuckLake Parquet 并执行提交后派生写入**：持久化含受保护物理基础列 `ingest_provenance VARCHAR NOT NULL` 的 DuckLake Parquet；**仅在 DuckLake 对应批次成功提交后**，通过现有 `PostCommitHooks` 发布 Step 7 准备的派生写入（DuckLake 写入失败时不得发布该批次的标签索引或会话脏集；v1 保留 HTTP Event 与 `http_*_body` 物理列并存，§6 G16 定量实测混合集群扫描开销以评估 v1.1 是否去重）。

#### B. `AuthorizedRecording` 独立入湖策略
- 仅由 §1.2 独立受信任录制路由/凭据授予 `IngestProvenance::AuthorizedRecording`（落盘 `ingest_provenance = 'AUTHORIZED_RECORDING'`）；**完全跳过 Step 1 观测截断、Step 3 未授权 Target/类目剥离与 Step 6 观测属性剥离**，且是**唯一**允许填充 `record_category` 及 12 个 `mocker-v1` 录制晋升列的入口；
- 若命中授权老录制兼容路径（`sync_target_attributes_and_events`），**严禁重包、转码或覆写授权录制 Event 中已有的原始编码 Target 字节**；对于加密/非明文模式下写入 Event 的授权录制 Target，TheLake 入湖层保持原始编码字节在 `events` 与 `http_*_body`（供 `MockerRowMapper -> targetCodec.decodeStrict()` 无损回读），而**全部观测读端与观测正文查询必须严格执行 `payload.capture IN ("disabled", "policy_suppressed")` 最高抑制优先规则**；超出录制硬顶时显式拒收；
- **G4 作用域**：§1.1 与 G4 的「`traces.attributes` 0 载荷键」严格限定于**归一化观测行**，不破坏 `AuthorizedRecording` 底层录制行。

#### C. TraceQL 共享 8 键 HTTP 正文别名三段完整路由
在 `thelake` 冻结单一共享常量表 **`PayloadPolicy::HTTP_BODY_ALIASES`（共 8 键）**，由规范化清理、TraceQL SQL 生成、动态投影、Rust 后过滤与读端归一化共用：
- **请求体（4 键 → `http_request_body`）**：`http.request.body`、`http.request.body.content`、`http.request_body`、`sp.http.request.body`
- **响应体（4 键 → `http_response_body`）**：`http.response.body`、`http.response.body.content`、`http.response_body`、`sp.http.response.body`

三段全通：
1. **SQL 表达式映射（`src/sql/tempo/mod.rs:450-466, 670-691, 732-744`）**：全部 8 个别名映射至物理列 `http_request_body` / `http_response_body`；**无论正向还是否定正则谓词（`!=` / `!~`）**，当 Span 携带 `payload.capture IN ("disabled", "policy_suppressed")` 时，一律直接判为不命中（严禁经 `COALESCE(..., '')` 误命中否定谓词）；
2. **动态 Filter 投影白名单（`src/sql/tempo/mod.rs:46-64, 208-223`）**：将 `http_request_body`、`http_response_body` 加入 `FILTER_BASE_CANDIDATE_COLUMNS`，仅显式引用任一别名时动态投影进 `filter_base` CTE；
3. **Rust 二次后过滤闭环（`src/compat/backends/ducklake_traces.rs:435-447, 1081-1098`）**：保留**逐 Span 级** SQL 谓词匹配标志供 Rust 后过滤使用，严禁误滤为 0 条，也严禁向普通摘要响应泄漏正文。

### 4.2 集中式 `PayloadPolicy` 与标签索引治理
1. 在 `thelake` 建立单一 `PayloadPolicy` 模块，**写侧、晋升侧与读侧三闸执行**，覆盖 Span、Event、Resource、Link 全部 4 种属性源；
2. Event 标签索引采用**显式低基数元数据白名单**，屏蔽全部正文/Headers/SQL、全部 6 个未授权旧 Target 属性与全部载荷状态/抑制/省略标记键（含 `payload.omitted_reason`、`payload.headers.omitted_reason`、`payload.truncated`、`payload.redacted`、`payload.capture`、`payload.headers.capture`）；
3. 常规 Tag 名/值发现禁止扫描完整 `events` `VARIANT` 列；读侧在返回前同样经 `PayloadPolicy` 纵深防御过滤。

---

## 5. 五方代码对齐清单与合并/启盘顺序（全在未合 PR 收口）

### 5.1 `sp-agent-java`（合并整合 `PR-O1` + `PR-O2`）
1. `OtelTelemetryBridge` & `ObserveSpanEmitter`（挂载于 `OtelSdkRuntime`）：支持带时间戳与属性的 `Span Events`，保留 `ScopedIdGenerator` 精确 `(traceId, spanId, parentSpanId)` 串联；保留键过滤扩展到观测 Traces / Logs / Metrics 及 Resource 配置；Resource 合并后写入线格式提示 `softprobe.telemetry.schema="softprobe.telemetry.v1"`；
2. **保留录制标签命名空间**：在 `ConfigService` / `Config`（`-Dsp.tags.*`）与 `MockUtils`（tag enricher）中强制剥离并告警 §1.2 全部 13 个保留回放/观测键，杜绝用户配置污染 `SpMocker.tags`；
3. 统一 `ObservePayloadPolicy`：落地 §3.2 非载荷硬上界、三层预算 + 提交前最终 `effectivePayloadBudget`、先脱敏后计费截断、**字段级 8 态载荷模型（`perBodyCap == 0` 强制写 `payload.capture="disabled"`、`sp.observe.headers.enabled == false` 强制写 `payload.headers.capture="disabled"`、单侧 Headers 省略独立写 `payload.headers.omitted_reason`）**、`OtelLogBridge` 最终 UTF-8 `<= 32 KiB` 截断 + `session.id` 传播；
4. 全栈协议插件按 §3.1 将正文/Headers/SQL 全部切至 `Span Events`（MQ 批量上限 `64` Events + 基于正文存在性的 `omitted_body_count`），元数据升级 `db.system.name` / `rpc.system.name` / 保留 `messaging.operation.type`，`SpRecV1Emitter` 自动将 `session.id` 传播至全部出站观测 Span；
5. 放开无 Arex 后端模式下的 RPC Provider 与 MQ Consumer `observeOnly` 入口 Span 发射（仍 100% 屏蔽回放/403/503/录制）；
6. `SpRecV1Encoder.FORBIDDEN_BODY_KEYS` 防御性追加 `rpc.request.body`、`rpc.response.body`、`messaging.message.body`、`http.request.headers`、`http.response.headers`。

### 5.2 `thelake`（补进未合 `PR #233`）
1. **入湖独占物理基础列 `ingest_provenance` 与洁净目录启动预检**：
   - 将 `ingest_provenance` 永久加入 `reserved_telemetry_column_names(TelemetryTable::Traces)`（`src/promotion.rs`）；
   - 在 `traces.sql`、`arrow.rs`、`api::ingest::process_traces_with_baggage` 新增受保护物理基础列 `ingest_provenance VARCHAR NOT NULL`（二态 `AuthorizedRecording | Observation`，严禁被调用方属性或自定义 Promotion 覆盖）；
   - 落地 §1.4 **Fail-Closed 洁净目录启动预检**（按物理 Catalog/Schema 作用域写入并校验 `softprobe_schema_version = 'telemetry.v1'` 标记及列/值/保留列约束，覆盖单工作区与多工作区共享物理 Catalog，拒绝静默挂载任何未清理旧目录）；
   - 严格分流 §4.1.A 与 §4.1.B，保证**仅 `AUTHORIZED_RECORDING` 填充 `record_category` 及 12 个 `mocker-v1` 录制晋升列**；
2. 落地 §4.1.A 观测八步入湖归一化（区分原始解码上限与归一化后规范上限、Step 3 前置剥离 6 个未授权旧 Target 属性与 `sp_category_type`/`sp.category.type` + `PayloadPolicy` 晋升双闸拒收、独立 64-MQ 限额 + **完整入站三分支互斥公式 + `final_omitted == 0` 显式移除属性 + `i64` 饱和算术 + `thelake_ingest_mq_batch_metadata_anomaly_total`**、544 KiB 单 HTTP Event 余量、四路独立抑制/省略优先链含 `payload.headers.omitted_reason`、Event 128 预留淘汰、Headers 合法 JSON 缩减、规范状态权威 promotion + 关闭 `arrow.rs:414-432` 同名属性兜底、物理列类型与自定义晋升校验、Promotion 全面软失败）+ §4.1.B `AuthorizedRecording` 无损通道；
3. 落地统一 §1.2 `isObservationVisible`（同步识别 **`sp.mode` 与 `sp_mode`**），全面覆盖 **`session_summary_aggregate.sql`（及 `PostCommitHooks` 提交后 `session_summary_dirty` 发布）**、`tag_index`、Tempo TraceQL（含否定正则）/详情、Session 与 SQL 共享片段；
4. **定向带时间窗 Session 详情携带字段级省略与抑制状态**：在 `src/sql/telemetry/compile.rs:501-513` 与 `src/api/mapping.rs` 的单会话定向详情查询中同步投影紧凑 Event 载荷状态（含 `payload.omitted_reason` 与 `payload.headers.omitted_reason`）与 `payload.capture` / `payload.headers.capture`（普通元数据/搜索查询仍 0 读 `events`）；
5. 落地 §2 规范字符串不透明性（修正 `any_value.rs` 与 `api/mapping.rs`，不对原生 `StringValue` 剥 `sp.json:`/`sp-json:` 前缀）；
6. 落地 §4.1.C 共享 8 键 TraceQL 三段路由 + §4.2 三闸 `PayloadPolicy` + `log.rs` 统一会话校验与优先级。

### 5.3 `blackbox`（Rust + Explorer UI + 承接归档 `explorer` Manifest，补进未合 `PR #87`）
1. **升级嵌入式 TheLake 依赖（首位前置）**：更新 `Cargo.toml` (`softprobe_runtime` `rev`) 与 `Cargo.lock` 至完成 §5.2 的 `thelake` commit；
2. **独立录制/观测传输身份与入湖前来源守卫**：
   - 暴露并鉴权独立录制入湖路由（如 `/v1/traces/recording`）与录制作用域凭据（写入 `AUTHORIZED_RECORDING`），与观测 `/v1/traces`（写入 `OBSERVATION`）彻底分离（未获有效录制作用域凭据访问录制路由一律显式返回 HTTP 401/403 非 2xx）；在 `src/otlp_bridge.rs:247-374` 先判定 `IngestProvenance` 并显式透传给嵌入式 TheLake；
   - `Observation` 路径显式拒收 `sp.rec.*`/`sp.internal.*`，**完全跳过** `normalize_dotted_mocker_attrs`（绝不改写 `sp.mode`）与 `sync_target_attributes_and_events`（绝不由 `sp_target_*` 合成或覆写规范观测 Event）；
   - `AuthorizedRecording` 老录制路径保留点号 `sp.mode` 且 `sync_one_side`（`src/legacy/otlp_trace_b64_compat.rs:159-244`）**绝不重包、转码或覆写授权录制 Event 中已有的原始编码 Target 字节**；
3. **迁入权威 Manifest 生成器**：从归档 `softprobe/explorer`（`isArchived=true`）迁入 `manifests/{README.md,llm-v1.yaml,mocker-v1.yaml}` 与 `scripts/merge_telemetry_manifests.py`，新增 `db_operation`（`from: attribute, key: db.operation.name`），重新生成 `config/softprobe-promotion.yaml` 并加 CI 字节一致性校验；`otlp_bridge.rs` 两张缓存键均加 `manifest_hash`；
4. **Rust 侧统一载荷解析器**：供 `blackbox_mcp/tools.rs`、`mocker.rs`、`routes.rs`、`semantic_actions.rs` 共用，严格遵守**四路独立抑制/省略优先（含 `payload.omitted_reason`、`payload.headers.omitted_reason`、`payload.capture IN ("disabled","policy_suppressed")`、`payload.headers.capture="disabled"`，禁一切低优先来源与 OBI helper 覆写）**与**规范明文不透明**，同时归一化请求/响应 Headers 并标记 `Truncated`/`Redacted`/`Omitted`/`Disabled`/`PolicySuppressed` 防冒充无损用例；
5. **Explorer 统一载荷归一化器与回放谓词对齐**：新建 `explorer/src/payloadNormalizer.ts`（四路独立抑制/省略优先含 `payload.headers.omitted_reason`、共享 8 键别名、规范明文不透明、重复/部分 Event 合并、兼容字符串化 `"true"`/`"0"`、支持 HTTP/DB/RPC/MQ Event），统一接入 `tempoApi.ts`、`spanSemantics.ts`、`e2eForest.ts`、`E2eTraceGraph.tsx`、`SessionDetailView.tsx`、`ProductSessionDetailView.tsx`、`sessionTrajectory.ts`、`thelakeProxy.ts`；`explorer/src/spUnifiedTrace.ts` 同步识别 `sp.mode` 与 `sp_mode` 及 §1.2 `isObservationVisible`。

### 5.4 `meerkat`（狐獴，全新首发，补进未合 `PR #12`）
1. **部署模式与全查询 Schema 能力感知 + 洁净启动预检**：
   - Dedicated workspace scope 使用 `DESCRIBE traces` 探测并缓存列能力（Shared scope 返回 403）；探测/鉴权失败严格 Fail-Closed，绝不推进水位；覆盖 Worker 窗口/两套 Keyset、API 样本查询（均晚物化 `http_*_body`）与依赖查询；全量改用 `TIMESTAMP_NS`；全部 SQL/Rust 回放排除谓词（`source.rs`、`blackbox_client.rs`）对齐 §1.2 `isObservationVisible`（同步识别 `sp.mode` 与 `sp_mode`）；
   - 落地 §1.4 Fail-Closed 启动预检，校验 `meerkat_protocol_version = 'telemetry.v1'` 标记及 `materialization_rev` / `is_deleted` 基础列，拒绝挂接未清理旧库或旧 Parquet 分区；
2. **两阶段确定性子依赖归因 & 两套运行时独立修订契约（DuckLake `ducklake.rs` + 本地分桶 Parquet `lake/mod.rs` & `lake/keys.rs` 全覆盖）**：
   - 阶段 1：`TIMESTAMP_NS` + settle lag（默认 `5s`，支持迟到视野 = `settle_lag + overlap_window`）筛候选 HTTP `SERVER` 入口并晚物化 `http_*_body`（命中 `payload.capture IN ("disabled","policy_suppressed")` 时返回受抑制空值）；
   - 阶段 2：按本批 `trace_id` + 扩展窗发起窄元数据查询（含中间祖先骨架，0 `events`、0 `http_*_body`，复用 §1.2 `isObservationVisible`）；沿 `(trace_id, parent_span_id)` 防环归属至最近合法 `SERVER` 入口；按 `失败 DB > 写操作 > 读操作 > 其他` + `(timestamp_ns ASC, span_id ASC)` 全序汇总；
   - **Day-1 洁净基础 Schema**：`meerkat_biz_events` 与 `meerkat_biz_event_keys` 自首日建表即含 `materialization_rev BIGINT NOT NULL DEFAULT 1` 与 `is_deleted BOOLEAN NOT NULL DEFAULT FALSE`（重叠窗口覆写或重算时单调递增 `materialization_rev` 并严格保留源 Span 原始 `timestamp_ns`/`occurred_at_ns`/`event_ts`，确保时间窗与按日分区裁剪永远可见最新代际）：
     - **契约 1 · 语义业务事件（`meerkat_biz_events`）**：全部查询、分析、故障读取与压缩均先按 `QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, event_id ORDER BY materialization_rev DESC, timestamp_ns DESC) = 1` 选出最新单胜出者并排除墓碑（`NOT is_deleted`），然后再应用可变业务字段过滤（`lookup_hash`、`is_biz_failure`、`biz_code` 等）；
     - **契约 2 · 旅程查找键集（`meerkat_biz_event_keys`）**：修订拥有者为源 Span `(workspace_id, event_id='trace_id:span_id')`（与规则特定 `meerkat_biz_events.event_id` 解耦，完整保留无语义规则的纯拓扑入口）：先按 `(workspace_id, event_id)` 选出**最新有效键集代际 `MAX(materialization_rev)`**，保留该代际内**全部**非墓碑成员并按复合键 `(workspace_id, key_hash, hmac_key_version, event_id, direction, field_path)` 去重（完整保留单 Span 多同胞键、多 HMAC 轮转版本与 `peer_keys_json`）；空替代键集通过新代际显式墓碑表达（本地分桶 Parquet `keys.rs` 同步维护按日 `span_key_generations` 代际权威侧表确保 `key_bucket` 裁剪前即可见跨桶新代际/空替代集）；`key_hash IN (...)`、`blocked_fields` 与 `per_key_limit` 严格置于代际选择与墓碑剔除**之后**；
3. **统一 Session 归一化与语法对齐**：`meerkat-core/src/otlp_span.rs` 落实全 4 字段独立抑制/省略优先（含 `payload.omitted_reason`、`payload.headers.omitted_reason`、`payload.capture IN ("disabled","policy_suppressed")`、`payload.headers.capture="disabled"`，禁任何低优先来源与 OBI helper 覆写）+ 不透明明文归一化 + `rpc.system.name`；`meerkat-api/src/blackbox_client.rs:666-677` 对齐 `0x21..=0x7E` (`1..=128`B)。

### 5.5 `backend`（Arex，补进未合 `PR #597`）
1. **上游录制资格前置 + 严格分离录制与观测传输身份**：
   - `OtlpReceiverService` 在按属性判定 `isRecV1`/`isLegacy` **之前**先校验受信任的录制入湖资格（无录制资格的调用方绝不可因属性触发 `SpMocker` 录制存储）；
   - 在 `ThelakeClient`、`StorageStorePgAutoConfiguration` 与 `AgentTracesOtelExporter` 中分离录制传输身份（仅供 `ThelakeMockerRepositoryProvider` 调用独立录制路由/凭据）与观测传输身份；
   - **`OtlpGenericTraceForwarder`**（含主导出器 `AgentTracesOtelExporter` 与直连 TheLake 回退路径）及 **`BlackboxOtlpTraceForwarder`** 一律只能使用**观测**传输身份（主导出器不可用时绝不借用录制路由或录制凭据），且 `OtlpGenericTraceForwarder` 在转发前前置执行 §1.2 `isObservationVisible`（覆盖原始 Span/Resource 属性）并拒收 `sp.rec.*`/`sp.internal.*`；
2. **Backend 观测投影对齐 §3.2 字段级 8 态载荷模型与线格式提示**：
   - `ThelakeMockerRepositoryProvider` 与 `SpMockerToStandardOtlpConverter` 均在导出 OTLP Resource 上写入线格式提示 `softprobe.telemetry.schema = "softprobe.telemetry.v1"`（绝不作为可信来源依据）；
   - 在 `SpMockerToStandardOtlpConverter`、`StandardOtlpSpanEnricher`（观测转发路径按 §3.1 用规范 `Span Events` 输出正文/Headers/SQL）及 `ThelakeBlackboxSpanEnricher`（老录制观测展示投影，不改底层无损 Target）全面落地字段级 8 态标记：`includeHttpBodies == false` 写 `payload.capture = "disabled"`；加密或 `pseudonymResidual == true` 禁明文展示写 `payload.capture = "policy_suppressed"`；二进制或解码失败写仅元数据 Event + `payload.omitted_reason = "binary" | "decode_error"`；单侧 Headers 省略写 `payload.headers.omitted_reason`；后端截断写 `payload.truncated = true`；
3. **有损转换前评估、权威分权、冲突拒收、无碰撞持久化与 4 态严格解码**：
   - 在 `OtlpReceiverService`（`convertLegacySpanToMocker` 与 `convertRecV1SpanToMocker`）执行键名改写与有损转换**之前**，基于原始 Span Attributes 与 Resource Attributes 评估 `hasAuthoritativeReplayEvidence` 并无损写入产出的 `SpMocker`；
   - **`sp.rec.v1` / `direct_obs` / `obs_disabled` 冲突 Fail-Closed 拒收**：凡 `!hasAuthoritativeReplayEvidence && hasTagReplayEvidence` 一律在 `OtlpReceiverService` / `AgentWorkingService` 显式拒收；
   - **`AgentWorkingService.isReplayArtifact(Mocker)`** 仅采信 `hasAuthoritativeReplayEvidence`（绝不因 `sp.obs.mode` 或可配置 `SpMocker.tags` 跳过假名化、暂停门禁、审计或 `SpanRelation`）；
   - **观测转发与无碰撞授权存储透出**：`AgentWorkingService` 转发触发、`SpMockerToStandardOtlpConverter.shouldBridge` 与 `BlackboxOtlpTraceForwarder`（单条/批量）统一执行 §1.2 `isObservationVisible`；`ThelakeMockerRepositoryProvider.toSpan` 保持走 `AuthorizedRecording` 通道（双形态 >1 MiB `Target` 100% 原字节无损），对仅来自 `SpMocker.tags` 的老格式回放证据**排他性地仅向顶层透出受保护点号键 `sp.mode = "replay"`**（原 tag 为 `"full-replay"` 时保留 `"full-replay"`），**绝不透出 `sp.replay.id` 或 `sp.record.environment`**，满足 §1.2 四项 `MockerRowMapper` 往返不变量；
   - **`QUALIFY_DEDUP` 前置录制资格 + 4 态严格解码适配器**：`MockerLakeSql` 在 `QUALIFY_DEDUP` **之前**执行 `WHERE record_category IS NOT NULL AND ingest_provenance = 'AUTHORIZED_RECORDING'`；`MockerRowMapper` 与 `MockerTargetCodec` 落地 §1.4.3 逐侧 **4 态**（含合法 `ABSENT` 留 `null`、`decodeStrict` 对可识别态解码失败显式抛错、保留合法编码空 `Target`、`UNKNOWN_OR_AMBIGUOUS` 显式抛错）。

### 5.6 合并顺序与洁净启盘部署规范
1. **代码开发与 PR 合并顺序**（全在未合 PR 收口，过 §6 全部 16 项真下游门禁后合入）：
   `1. thelake（§5.2） → 2. blackbox（先升嵌入式 thelake 依赖 + §5.3） → 3. backend（§5.5） → 4. meerkat（§5.4） → 5. sp-agent-java（§5.1）`
2. **洁净启盘部署**：`thelake`、`blackbox`、`meerkat` 及 `backend` 的 TheLake 存储均使用全新 DuckLake Catalog / 清空初始化 PG 派生表启动，并由 §1.4 启动预检自动兜底拒绝静默挂接任何未清理旧库。

---

## 6. 交付前强制端到端验收门禁（16 项真下游硬断言，零 Mock）

打真实 `sp-agent.jar`（JDK 8 + JDK 21），拉起本机**真实 Blackbox + 真实 TheLake DuckLake + 真实狐獴 + 真实 Backend 转发与存储夹具 + 真实业务应用**，全部通过且日志硬扫描零静默降级/异常方准合并：

- [ ] **G1（全 Schema 零 Binder Error + 部署模式边界）**：在 v1 canonical 基础表、无 `db_operation` 晋升表、含 `db_operation` 晋升表三种合法 v1 Schema 上，狐獴窗口查询、两套 Keyset 查询与 API 样本查询全通；Dedicated `DESCRIBE` 生效，Shared scope 403 与探测失败严格 Fail-Closed 且水位不前进。
- [ ] **G2（晋升生效、类型冲突拒绝、保留自定义列 & 洁净目录 Fail-Closed 预检）**：应用新版 `softprobe-promotion.yaml` 后 `db_operation` 物理列非空命中且 `manifest_hash` 刷新两张缓存；预置不兼容物理列（如 `db_operation BIGINT`）显式拒收（409/422）并保留上一可用 manifest；工作区既有自定义晋升列完整保留；自定义晋升声明 `ingest_provenance` 一律拒收；**§1.4 启动预检在独立与多工作区共享物理 Catalog 下均显式拒绝挂接缺少 `softprobe_schema_version='telemetry.v1'` 标记（含已删 `promotion_specs` 但遗留同名自定义列的情形）、缺少 `ingest_provenance` 列或该列允许 `NULL`（即便当前无 `NULL` 行）、含 `NULL`/非法来源值、或含活跃/已停用 `ingest_provenance` `promotion_specs` 的旧目录**。
- [ ] **G3（多层链路、运行时双修订契约、多键代际与压缩一致性 & 狐獴预检）**：覆盖嵌套双 `SERVER`、中间 `INTERNAL`/`RPC CLIENT` 祖先、同时间戳平局、`TIMESTAMP_NS` 纳秒不重选、重启/重试后 `materialization_rev` 单调递增、首次非空 `SELECT` 在重叠窗口内被迟到失败 `UPDATE` 确定性覆写为 `UPDATE`；在 DuckLake 与本地分桶 Parquet 双实现上验证：① 语义事件「旧版本含失败态、新版本转成功/墓碑」过滤查询、重启与压缩后 **0 复活**；② 查找键集「单 Span 多同胞键、单 Span 多匹配规则、无规则纯拓扑入口、HMAC 密钥轮转多版本、新代际替换为 0 键（含跨分桶旧键）」100% 精确；③ 狐獴启动预检显式拒绝缺少 `meerkat_protocol_version='telemetry.v1'` 标记或缺少 `materialization_rev`/`is_deleted` 的旧表或旧 Parquet 分区。
- [ ] **G4（观测行 `attributes` 洁净、物理 `ingest_provenance` 不可伪造、录制判别列隔离、未授权 Target 晋升阻断 & MQ 三分支）**：对所有 `OBSERVATION` 行，`traces.attributes` 中全部 15 个载荷键、6 个未授权 `sp_target_*` 与 `sp_category_type`/`sp.category.type` 恒为 **0**，全部 12 个 `mocker-v1` 录制晋升列（含 `record_category`）恒为物理 `NULL`，且调用方伪造 `ingest_provenance="AUTHORIZED_RECORDING"` 属性无效（物理列仍为 `OBSERVATION`）；旧 Agent attribute 形态载荷无损迁入规范 Event；省略/抑制/旧 Target 冲突与直接针对 `sp_target_request_json`/`sp_target_req` 的自定义晋升列恒 `NULL`；128 诊断 Event 合成不超 128；MQ 三分支夹具精确结算。
- [ ] **G5（Headers-only Baggage 会话恢复）**：仅通过 `http.request.headers` 传入 `baggage: sp.session.id=...` 的请求准确解析 `session_id` 并关联子 Span。
- [ ] **G6（8 个 HTTP 别名 TraceQL 冷正文搜索端到端 HTTP 响应通过，含否定正则抑制守卫）**：覆盖共享表**全部 8 个 HTTP 正文别名**（含组合与否定选择器 `!=`/`!~`），验证 legacy attribute-only Span 剥离 `attributes` 后真实 `/api/search` 经 SQL + Rust 逐 Span 后过滤最终 HTTP 响应命中，普通摘要不泄漏正文，且携带 `payload.capture IN ("disabled","policy_suppressed")` 的行在**正向与否定正则查询中均不误命中**。
- [ ] **G7（`tag_index` 零污染、提交后发布隔离与零 `events` 扫表）**：`{"code":"E4012"}`/短 SQL/Redis 命令与 `payload.capture`/`payload.headers.capture`/`payload.headers.omitted_reason` **0 条**进 `tag_index`；回放行（含 `sp.mode`/`sp_mode`）0 进入 `tag_index`；读侧 `PayloadPolicy` 纵深过滤生效；**DuckLake 批次写入失败时发布 0 条 `tag_index` 与 `tag_value_index` 记录**；普通 Tag 发现 **0 扫描 `events`**。
- [ ] **G8（HTTP 物理列、脱敏、畸形输入、字段级独立抑制/省略、合法 Header 缩减 & 最大 HTTP Event 无损）**：200 JSON、静默 200（`E4012`）、500、ISO 20022 XML、GBK 响应、异步 Servlet、显式空体 `""`、畸形/半截敏感 JSON/XML、全局关闭 `0`（`payload.capture="disabled"`）、独立关闭 Headers（`payload.headers.capture="disabled"` + 保留 Body）、① 正文保留且 Headers 预算耗尽仅写 `payload.headers.omitted_reason="budget_exceeded"`、② 二进制正文写 `payload.omitted_reason="binary"` 且安全 Headers 保留、③ 仅请求侧 Headers 省略而请求体与响应完整保留、`512 KiB Body + 16 KiB Headers` 合法最大 HTTP Event 接收端 100% 完整保留、2 MiB 大包直通全通过。
- [ ] **G9（Promotion 全面软失败、禁 Arrow 兜底 & 未授权 Target 晋升物理 `NULL`）**：带可选 HTTP `json_path`（含 `int64` 列）的工作区写入 ISO 20022 XML、截断 JSON、以及合法 JSON 但字段为非数字字符串（且同时存在同名用户 attribute）时均落 `NULL`（绝不回退同名 attribute）、整批 200 入湖不失败；直接针对 `sp_target_request_json` / `sp_target_req` 的自定义观测晋升列物理值恒 `NULL`。
- [ ] **G10（极端单 Span 尺寸保骨架 + 过载与 4 MiB 独立测试）**：在空闲队列容量下，同时发中文+Emoji、双侧最大 Body、最大 Headers 与 1.1 MiB 超长异常描述，验证 `effectivePayloadBudget` 降级正文并 **0 次尺寸拒收**；独立用例验证队列背压与 4 MiB Sender 边界。
- [ ] **G11（跨批次子 Span 与日志 `session.id` 贯通）**：独立分批导出的入口 Span、出站子 Span、异步回调与 `logs` 表日志共享同一 W3C `trace_id`、正确 `parent_span_id` 与合法含 `+`/`=` 及 percent-encoded baggage 的 `session.id`，狐獴日志 API 正常查询不拒收。
- [ ] **G12（Blackbox Rust 一键转用例 + 不透明明文 + 四路独立抑制阻断 OBI Helper）**：纯 Event HTTP 链路转为含完整请求/响应 Body & Headers 的可回放用例；字面明文 `"SGVsbG8="`、`"sp.json:hello"`、`"sp-json:hello"`、`"  hello  "` 与显式 `""` **逐字节保真**；覆盖 Agent/Backend 抑制父节点、Body/Headers 独立省略 + 有体 OBI helper、入湖前旧 Target 冲突夹具，均绝不误恢复受抑制字段或冒充无损用例。
- [ ] **G13（Explorer 全路径 + 狐獴双 Session API 逐字节等价 & `session_summary` 回放隔离与提交后发布顺序）**：覆盖部分 Event、重复 Event、显式 `""`、Body/Headers 独立省略四夹具、Agent/Backend 抑制父节点、入湖前旧 Target 冲突夹具、`"sp.json:hello"`/`"  hello  "`，验证 Tempo `/api/traces/{id}`、带时间窗 `/v1/sessions/{id}`、无时间窗详情与狐獴 `/v1/traces` fallback 产出等价归一化 HTTP Body/Headers 及省略/抑制态，且 Explorer 正确解析 HTTP/DB/RPC/MQ Event；同时验证 **TheLake PG `session_summary` 与 `/v1/sessions/search` 严格执行统一 §1.2 `isObservationVisible`，对回放行（含 `sp.mode`/`sp_mode` 及纯 tag 老格式回放）返回 0 条污染记录；在延迟 DuckLake 提交同时并发运行 reducer 时，提交前 0 条脏代际可被认领，提交后首次归约准确收录该可见会话（含超出周期重建窗口的合法迟到时间戳）**。
- [ ] **G14（无 Arex 非 HTTP 入口 & MQ 三分支精确结算、零值移除与饱和边界）**：`observeOnly` 模式下真实跑通 Dubbo Provider、MQ Consumer、单条 MQ Span（0 批异常计数）；合法批量（65/1/1→1、100/36/36→36、128/64/64→64、200/136/136→136，分支 A、0 异常）；① 合法 `total`+唯一索引+仅元数据 Event+缺省 `existing_omitted` → 分支 A、`1`、`0` 异常；② 至少 2 条 Event 且缺失 `total` + 仅元数据 Event + 缺省 `existing_omitted` → 分支 B、`1`、`1` 异常；③ 既有正数 `existing_omitted=1` 经分支 A 结算为 `0` → 彻底移除 `messaging.batch.omitted_body_count`；④ 仅在丢弃尾部的重复/缺失/越界索引及 `existing_omitted=i64::MAX` 饱和算术边界（分支 B、1 异常、无溢出）；全部收口 `<= 64` `messaging.message` Events、0 Arex 线程、0 回放 403/503 误拒。
- [ ] **G15（双开、传输身份隔离、权威分权回放、4 项往返不变量 & 4 态 Target 严格解码）**：双开零二次读流；**>1 MiB Arex `Target` 在 `sp_target_req`/`resp` 与 Event 两种形态下均经独立录制传输身份 100% 原始编码字节无损入湖并严格解码成功**；独立验证：① 无有效录制作用域凭据调用录制路由收到显式 HTTP 401/403 非 2xx；② 同 trace 混合合法 `AUTHORIZED_RECORDING` 入口/依赖录制与携带 `softprobe.telemetry.schema="softprobe.telemetry.v1"` + `sp_category_type` 的 `OBSERVATION` 行，验证 `MockerLakeSql` `QUALIFY_DEDUP` 前置过滤仅回读真实录制行、0 观测行混入；③ Backend `OtlpGenericTraceForwarder` 主导出器与直连回退路径均走观测身份且无录制资格调用方无法触发 `SpMocker` 录制转换；④ 仅带 `sp.mode="full-replay"` 直投 Blackbox、仅带 Resource `sp.mode="full-replay"` 走老 Backend OTLP 与 rec-v1 转换，全部 0 进入观测（含 `session_summary` 与 Meerkat）；⑤ 纯 tag 老格式回放变体经真实 Blackbox 归一化→晋升→落盘→`MockerRowMapper` 回读（覆盖两种属性顺序）严格满足 §1.2 四项往返不变量且 0 进入观测；⑥ **4 态 `decodeStrict` 矩阵**：逐一覆盖 `ABSENT+DEDICATED_ATTR`、`DEDICATED_ATTR+ABSENT`、`ABSENT+DIRECT_EVENT_COLUMN`、`ABSENT+ABSENT`、`可识别编码但受损内容→显式兼容报错（禁造空 Target）`、`不可识别/歧义格式（UNKNOWN_OR_AMBIGUOUS）→显式兼容报错`、`合法编码空 Target→保真回读`，且加密/非明文 Event Target 在观测读端 0 暴露；⑦ 合法非回放 `direct_obs`/`obs_disabled` 录制正常执行假名化、暂停/失效门禁与 `SpanRelation` 索引，带冲突回放样标签的录制 Agent 剥离且 Backend Fail-Closed 拒收；⑧ Backend 抑制父节点正确携带抑制标记。
- [ ] **G16（Manifest 一致性、真实内嵌版本与混合集群 PB 级定量基线）**：验证生成 manifest 与提交 `config/softprobe-promotion.yaml` 字节一致；打印并核对编入 Blackbox 的 TheLake commit SHA；实测记录各核心查询（含 Meerkat API 样本查询、授权录制属性含大 Target 的混合集群元数据扫描开销）的 Parquet 扫描字节数、Zstd 压缩后体积与写期内存基线。
