# Bilive 直播间监控操作能力扩展 (node-server 设计文档)

> 配套前端设计文档见 [`node-manage/todo/Todo-BiliveRoomControl.md`](../../node-manage/todo/Todo-BiliveRoomControl.md)。
>
> 本文档为**设计方案（待确认后实施）**，记录为 `node-manage` 的 `BiliveLiveRoom` 监控页补充房间控制操作与展示型数据增强的后端设计。

---

## 一、背景与范围

### 1.1 现状

- `BiliveLiveRoom` 页面每 5s 轮询 `POST /media/bilive/record/api/room`，由 `node-server` 代理录播机 `GET /api/room`，仅用于展示。
- `node-server/src/modules/media/service/bilive/biliveApiService.js` 中的 `biliveRecordApi` 仅封装了 2 个录播机接口：`getAllRooms`、`getFilesInfo`。
- 录播机为 **mikufans录播姬 2.20.0**（BililiveRecorder 2.x 系），通过 `bilive.host` / `bilive.port` + Basic Auth（`bilive.auth`）访问。

### 1.2 本次范围（仅支持以下能力）

| 操作 | 录播机接口（已核实） | 后端是否新增路由 |
| :--- | :--- | :---: |
| 开始录制 | `POST /api/room/{objectId}/start` | 是 |
| 停止录制 | `POST /api/room/{objectId}/stop` | 是 |
| 启用自动录制 | `POST /api/room/{objectId}/config`（仅 `{ autoRecord: true }`） | 是 |
| 禁用自动录制 | `POST /api/room/{objectId}/config`（仅 `{ autoRecord: false }`） | 是 |
| 录制中手动分段 | `POST /api/room/{objectId}/split` | 是 |
| 刷新信息 | `POST /api/room/{objectId}/refresh` | 是 |
| 删除房间 | `DELETE /api/room/{objectId}` | 是 |
| 添加房间 | `POST /api/room/`（`{ roomId, autoRecord }`） | 是 |
| 展示型增强 | `GET /api/room`（既有接口字段） | 否（前端消费既有返回即可） |

### 1.3 明确**不做**（超出本次范围）

- **不提供通用房间配置读写接口**（不做 `GET/POST /api/room/{id}/config` 透传），`autoRecord` 开关作为唯一特例单字段暴露；
- 不提供全局配置读写（`/api/config/global`、`/api/config/default`）；
- 不提供日志拉取（`/api/log/fetch`）、GraphQL（`/graphql`）代理；
- 不更改现有 `/record/api/room`、`/record/api/file` 的既有行为与返回结构。

### 1.4 依据与核实结论

- 已对照上游 `BililiveRecorder/BililiveRecorder` 的 `RoomController`：
  - `SetRoomConfig` DTO 字段均可空（`bool? AutoRecord`、`Optional<T>? ...`），服务端 `config.ApplyTo(room.RoomConfig)` **局部覆盖**，故仅提交 `{ autoRecord }` 不会影响其它配置；
  - `POST /api/room/` 使用 `CreateRoomDto`，`RoomId <= 0` 返回 400；房间已存在时仅同步 `AutoRecord`；
  - `DELETE /api/room/{id}`、`POST /api/room/{id}/start|stop|split|refresh` 均返回 `RoomDto`；
  - `FetchRoom(int roomId)` 匹配 `ShortId == roomId || RoomConfig.RoomId == roomId`，存在短号与其它房间 roomId 冲突的可能，故**统一使用 `objectId`（GUID）** 作为定位参数。
- 已对线上录播机做只读探测：`/api/room`、`/api/room/{id}`、`/api/room/{id}/config`、`/api/room/{id}/stats`、`/api/room/{id}/ioStats`、`/api/version` 返回正常；不存在房间返回 HTTP 404 + `{"code":-4,"message":"Room not found"}`。

---

## 二、接口契约（`mediaBiliveApi.js`，basePath `/media/bilive`）

所有新增路由继承模块 `defaults`：
- `allowCIDR`
- `needSecret`（`mAou5820.media.bilive-record`）
- `needAuth: authManage(PERMISSION.MEDIA_MANAGE)`

统一 `method: POST`（延续现有客户端约定；内部由 `node-server` 转发为录播机的 POST / DELETE）。

| 路由 | 请求体 | 录播机转发 | 响应数据 |
| :--- | :--- | :--- | :--- |
| `POST /record/room/start` | `{ objectId: string }` | `POST /api/room/{objectId}/start` | `RoomDto` |
| `POST /record/room/stop` | `{ objectId: string }` | `POST /api/room/{objectId}/stop` | `RoomDto` |
| `POST /record/room/split` | `{ objectId: string }` | `POST /api/room/{objectId}/split` | `RoomDto` |
| `POST /record/room/refresh` | `{ objectId: string }` | `POST /api/room/{objectId}/refresh` | `RoomDto` |
| `POST /record/room/setAutoRecord` | `{ objectId: string, autoRecord: boolean }` | `POST /api/room/{objectId}/config` body `{ autoRecord }` | `RoomConfigDto` |
| `POST /record/room/delete` | `{ objectId: string }` | `DELETE /api/room/{objectId}` | `RoomDto` |
| `POST /record/room/add` | `{ roomId: number, autoRecord?: boolean }` | `POST /api/room/` body `{ roomId, autoRecord }` | `RoomDto` |

> 说明：
> - `add` 的 `autoRecord` 未传时默认 `true`（与上游 WebUI 添加房间默认行为一致）。
> - 响应直接透传录播机返回体（与现有 `/record/api/room` 透传风格一致），前端不依赖写操作返回值更新 UI，成功后仍以重新拉取 `/record/api/room` 为准。

### 2.1 参数校验（`preCheck`）

| 字段 | 规则 | 实现方式 |
| :--- | :--- | :--- |
| `objectId` | 非空字符串，UUID 格式（`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`，忽略大小写） | `checkBodyKeyMatch(req, 'objectId', [/uuid/i])` |
| `autoRecord`（setAutoRecord 必填 / add 可选） | 布尔类型 | `preCheck` 内 `checkBodyKeysExists` + `typeof === 'boolean'`，否则 `__throwMessage('autoRecord 必须为布尔值。', -3, 400)` |
| `roomId`（add） | 正整数（`Number.isInteger(v) && v > 0`） | `preCheck` 内自定义校验，失败 `__throwMessage('房间号必须为大于 0 的整数。', -3, 400)` |

---

## 三、后端设计

### 3.1 `biliveApiService.js`

- 现有 `biliveRecordCall` 仅有 `get` / `post`，且错误统一走 `rejectError`（**只记日志、吞掉异常返回 `undefined`**）。
  - 现有读接口 `/record/api/room`、`/record/api/file` 保持现状不动，避免改变既有行为。
- 新增能力：
  1. 新增“写操作调用器” `biliveRecordActionCall`（包含 `post` / `delete`），既有 `biliveRecordCall` 保持只读行为不变；
  2. 写操作失败时**抛出结构化业务异常**：
     - 先 `rejectError(ex)` 记录原始错误日志；
     - 若录播机返回 404（`{ code, message }`）→ `__throwMessage('直播间不存在或已被移除。', -4, 404)`；
     - 其余网络/5xx/超时等 → `__throwMessage('调用录播机服务失败，请稍后重试。', -1, 502)`；
     - 不向客户端透传原始 `Error.message`（遵循 `AGENTS.md`）。
  3. `biliveRecordApi` 新方法：

     | 方法 | 说明 |
     | :--- | :--- |
     | `startRoomRecord(objectId)` | `POST /api/room/{objectId}/start` |
     | `stopRoomRecord(objectId)` | `POST /api/room/{objectId}/stop` |
     | `splitRoomRecord(objectId)` | `POST /api/room/{objectId}/split` |
     | `refreshRoomInfo(objectId)` | `POST /api/room/{objectId}/refresh` |
     | `setRoomAutoRecord(objectId, autoRecord)` | `POST /api/room/{objectId}/config` body `{ autoRecord }` |
     | `addRoom(roomId, autoRecord = true)` | `POST /api/room/` body `{ roomId, autoRecord }` |
     | `removeRoom(objectId)` | `DELETE /api/room/{objectId}` |

### 3.2 `mediaBiliveApi.js`

- 新增 7 条路由（见第二章接口契约），复用 `checkBodyKeysNotBlank` / `checkBodyKeyMatch` 及自定义 `preCheck`。
- 路由回调中补充操作审计日志：`__log.info(...)` 记录操作类型、`objectId`/`roomId`、操作人（`req.actor?.uid ?? req.userInfo?.id`）。
- `ignoreAccessPrint` 可沿用现有 `api/room` 路由的打印策略（写操作建议保留访问打印以便审计，具体以现有约定为准）。

### 3.3 边界与错误处理

- **开始录制**：录播机 `room.StartRecord()`，仅对开播中的直播间有效；非开播状态由前端禁用按钮兜底，后端不做额外状态判定（避免竞态）。
- **停止录制 / 手动分段**：仅录制中有效，同样由前端按 `recording` 状态禁用。
- **刷新信息**：会向 B 站发起请求，可能较慢；后端正常等待返回，前端需 loading 防连点。
- **删除房间**：仅移除录播机侧监控（含该房间的单独配置），**不影响** `node-server` 自身 `bilive_record*` 历史数据与已录文件。前端需二次确认。
- **添加房间**：录播机对已存在房间仅同步 `autoRecord`（幂等），不会重复创建。
- 所有写操作失败均返回结构化错误，不会静默成功。

---

## 四、改动清单 (Checklist)

### 4.1 `biliveApiService.js`
- [x] 新增写操作调用器 `biliveRecordActionCall`（含 `post` / `delete`；既有 `biliveRecordCall` 保持只读行为不变）
- [x] 新增写操作错误处理（失败抛出 `__throwMessage`，404 → `-4/404`，其它 → `-1/502`）
- [x] `biliveRecordApi` 新增 7 个方法：`startRoomRecord`、`stopRoomRecord`、`splitRoomRecord`、`refreshRoomInfo`、`setRoomAutoRecord`、`addRoom`、`removeRoom`
- [x] 保持既有 `getAllRooms` / `getFilesInfo` 行为不变

### 4.2 `mediaBiliveApi.js`
- [x] 新增 `/record/room/start`、`/record/room/stop`、`/record/room/split`、`/record/room/refresh`、`/record/room/setAutoRecord`、`/record/room/add`、`/record/room/delete`
- [x] 补齐参数校验（`objectId` UUID、`autoRecord` 布尔、`roomId` 正整数）
- [x] 补充操作审计日志（动作 + objectId/roomId + 操作人）

### 4.3 验证
- [x] `node --check` 校验所有改动文件语法
- [x] 客户端隔离冒烟：`biliveRecordApi.getAllRooms` 正常返回；不存在 `objectId` 删除返回 404 且映射为 `{ msg: '直播间不存在或已被移除。', code: -4, status: 404 }`
- [x] 只读接口逻辑未改动（`/record/api/room`、`/record/api/file`）
- [x] 新接口写操作冒烟：使用测试用房间验证 start / stop / split / refresh / setAutoRecord / add / delete（已完成前后端联调验证）
- [x] 异常路径联调：非法 `roomId` 返回 400；录播机不可达返回 502（已联调确认）

---

## 五、风险与约定

| 项 | 说明 |
| :--- | :--- |
| 写操作鉴权 | 全部继承 `authManage(PERMISSION.MEDIA_MANAGE)` + `needSecret` + `allowCIDR`，无公开暴露 |
| 不做通用配置透传 | 仅 `setAutoRecord` 单字段，降低误改模板/Cookie/路径等风险 |
| 定位参数 | 统一 `objectId`，规避 `ShortId` 与其它房间 `roomId` 冲突 |
| 第三方 fork 兼容性 | 以 2.20.0 实测与上游源码为准；如未来录播机升级需回归端点 |
| 错误透传 | 仅返回友好文案，不返回原始 `Error.message` 与堆栈 |
| 联调安全 | 写操作验证应在测试房间进行，删除房间需用户明确授权 |
