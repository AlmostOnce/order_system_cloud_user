# 学生端「再来一单」功能方案

> 状态：待评审、未实施（2026-12-11）
> 位置：`E:/order_system_cloud_user`（学生端 uni-app）
> 范围：CUSTOMER 端订单列表与订单详情；不涉及管理端。

---

## 一、先说现状：详情页已经有一个「再来一单」

这一点必须先讲清，否则容易重复实现。

`pages/order/detail.uvue` 第 46 行已有按钮，第 257 行有 `reorder()` 实现：

| 项 | 现状 |
|---|---|
| 显示条件 | `canReorder = order != null && order.items.length > 0 && status != '待支付'` |
| 执行方式 | 按订单明细**逐项串行**调用 `addToCart(windowId, productId, quantity, optionIds)` |
| 规格还原 | `selectionOptionIds(item.selectionKey)` 把 `selectionKey` 反解为选项 ID 数组 |
| 失败处理 | 允许部分成功；成功的进购物车，失败只计数 |
| 跳转 | 全部失败留在原页；否则 `navigateTo('/pages/order/confirm?windowId=…')` |

所以本次不是从零做，而是**补齐入口并修掉现有实现的三个缺陷**。

### 1.1 三个已确认的事实

**事实一：列表页拿不到菜品明细，不能直接复用现有逻辑。**

`OrderServiceImpl#pageByUserId` 用 `OrderDetailVO::from(orderDO)` 单参重载构造列表项，该重载把 `orderItems` 传 `null`，因此列表响应的 `items` 字段为 `null`。前端 `parseOrder` 把 `null` 解析成空数组。列表页只有金额、状态、窗口名，没有可加购的明细。

这意味着列表页要做「再来一单」有两个办法：客户端先取一次详情（`GET /orders/{id}`）再提交条目（B 方案），或由服务端按 `orderId` 自己读订单（C 方案，列表页无需先取详情）。让**列表接口**直接返回明细则不可取——20 单都要装配明细，读放大明显。

**事实二：`selectionKey` 可以无损反解为选项 ID。**

`ProductQuoteServiceImpl#selectionKey` 的定义是"升序 ID 以短横线连接，无规格为 `base`"，所以 `"3-7"` 就是选项 `[3,7]`。详情页的 `selectionOptionIds` 已经做了严格校验（正整数、严格升序、≤10 项），可以直接复用，**不需要新增"按订单还原规格"的接口**。

**事实三：购物车是"累加"语义，有硬上限。**

- 同一菜品同一规格再次加购，数量在原值上累加（`CartController` 的 `POST /cart/windows/{windowId}/items`）。**这条是逐项加购接口的行为**；本次改为替换语义后，再来一单不再走累加（见 §4.3）。
- 菜品种类上限 100，单项数量上限 99（`CartProperties` 默认值，可由 `CART_MAX_ITEMS` / `CART_MAX_QUANTITY` 覆盖）。
- 失败码：`CART_409_01` 规格失效、`CART_409_02` 窗口停业、`CART_409_03` 菜品下架、`CART_409_04` 种类已满、`CART_409_05` 数量超限。
- 新增行默认 `checked = true`（`cart-mutate.lua` 第 162 行）；但**已存在的行会保留原勾选状态**。这是逐项加购接口的坑：学生若曾把某道菜取消勾选，再点一次加购后该行仍是未勾选，结算页按 `checked` 过滤会静默排除。替换语义下整窗重写，这个问题自然消失。

### 1.2 现有实现的三个缺陷

| # | 缺陷 | 后果 |
|---|---|---|
| 1 | 逐项串行请求，一单 N 个菜品发 N 次 POST | 弱网下慢；中途断网后购物车留下半单，学生不知道加了哪些 |
| 2 | 失败只给计数（"已加入 3 件，2 件暂不可售"） | 学生不知道是哪两个菜、为什么失败，只能去购物车逐个对比 |
| 3 | 无价格变动提示 | 订单快照单价 `unitPrice` 与当前价可能不同，学生按原价预期结账 |
| 4 | **纯追加，无清空** | 本窗口购物车已有菜时，点击再来一单会叠加；学生按"买上次这些"的预期付款，实际多买了菜、多付钱 |

---

## 二、本次目标

五件事，按优先级排列：

1. **列表页增加入口**：不进入详情就能再来一单（最高频场景——翻到上周吃过的饭，直接再点一份）。
2. **替换而非叠加**：清空本窗口购物车后写入，结算页里只有这一单的菜，避免学生多买多付；本窗口非空时先确认，避免误删。
3. **请求从 N 次压到 1 次**：新增批量加购接口，单个 Lua 脚本原子提交，避免半单。
4. **失效项逐项可见**：返回"哪个菜、为什么失败"，而不是只给数量。
5. **价格变动可见**：批量结果带回当前单价，与订单快照比对后提示。

---

## 三、方案对比

| | A. 纯前端逐项加购 | B. 批量加购接口（推荐） | C. 按订单 ID 服务端重下 |
|---|---|---|---|
| 做法 | 把详情页逻辑抽成公共方法，列表页先取详情再逐项加购 | 新增 `POST /cart/windows/{id}/items/batch`，客户端一次提交全部条目 | `cart-service` 新增 `POST /cart/orders/{orderId}/reorder`，用**已有** `OrderServiceClient` 读订单明细 |
| 后端改动 | 无 | cart-service 批量接口 + product-service 宽松核价 | cart-service 新端点 + `order-api` 独立投影 + product-service 宽松核价；**order-service 代码不动** |
| 请求次数 | 1 + N | 详情页 1 次、列表页 2 次（先取详情） | 两个入口都是 1 次 |
| 原子性 | 无，可能半单 | 一次 Lua 原子提交，无半单 | 一次 Lua 原子提交，无半单 |
| 逐项失败明细 | 需要客户端自己拼 | 服务端返回 `failed[]` | 服务端返回 `failed[]`，工作量与 B 相同 |
| 价格变动感知 | 需再查一次购物车 | 详情页用本地快照价，列表页用详情返回的快照价 | 响应同时带当前价与订单快照价 |
| 对现有边界的影响 | 无 | 扩展 cart-service + 商品服务新增独立端点 | 复用 cart-service **已依赖**的 order-api（`CartCleanupServiceImpl` 在用），不新增依赖方向，不跨服务写 |
| 客户端复杂度 | 低 | 中（要反解 `selectionKey`、组装 items） | 低（只传 orderId） |
| 工作量 | 0.5 人日 | 2.5–3 人日 | 3.5 人日 |

> **B 与 C 都要 product-service 的宽松核价**。这不是 C 的额外负担：两种方案都要求"逐项失败原因"，而现有严格核价对规格非法是整批 400，cart-service 的降级探测又只在 ≤3 行生效（§5.3）。因此该端点与入口方案无关，是逐项失败明细的必需前提。

> **对 v1 的更正**：本文初稿把 C 写成"order-service 新增 `POST /orders/{orderId}/reorder`、破坏服务边界、3 人日以上"，该判断有误。核对依赖方向后确认：`cart-service` 的 `pom.xml` 已引入 `order-api`，`OrderServiceClient#getOrder` 返回的 `OrderCartSnapshotVO(orderId, windowId, items[productId, quantity, selectionKey])` 正是再来一单需要的输入，`CartCleanupServiceImpl` 已经在用这条链路。因此 C 的正确形态是**在 cart-service 内新增端点**，不搬加购逻辑、不跨服务写。

**选定 C**，理由有三：

1. **依赖关系已经存在**，不是新耦合：cart-service 读订单明细用的是已上线的内部契约，鉴权仍是用户自己的 Bearer Token（`GET /orders/{orderId}` 越权一律 404），不新增信任假设。
2. **两个入口都只需一次请求**，且客户端不再反解 `selectionKey`、不再组装 items。"再来一单"的规则（哪些状态允许、条目如何还原）只在一处，前端两份实现漂移的风险归零。
3. **C 的代价是可控的**：详情页点击时服务端要多读一次订单（订单行 + 明细查询 + 一次 user-service RPC 取昵称）。这一跳换来的是列表页 1 请求与前端零反解，而列表页才是高频入口。

**换方案也不会消失的必做项**：逐项失败收集、写入行 `checked=true`、价格变动提示、服务端幂等、Lua 原子写入。这些与 A/B/C 的选择无关，属于"解决所有问题"的硬成本。

**关于幂等**：`orderId` **不能**当幂等键——同一订单本来就被允许再次再来一单，用它去重会把正常操作吃掉。去重键只能用客户端 `requestId`。

若评审希望本期不改后端，可先落地 A，把接口留到下一期；但要接受"半单 + 无法逐项提示"这两个缺陷继续存在。

---

## 四、功能规则

### 4.1 哪些订单允许再来一单

| 订单状态 | 允许 | 说明 |
|---|---|---|
| 待支付 | 否 | 同一单还没付，再下一单只会制造两笔待支付订单 |
| 已支付 / 制作中 / 待取货 | 是 | 想加一份随时可以 |
| 已完成 | 是 | 主力场景 |
| 已取消 | 是 | 取消后想重新点 |
| 已退款 | 是 | 退款不代表不想吃 |

附加条件：订单明细非空。明细为空（历史异常数据）时不显示按钮。

### 4.2 失效项处理

| 情况 | 判定 | 结果 |
|---|---|---|
| 窗口停业或不存在 | `CART_409_02` | **整批失败**，购物车不动 |
| 菜品已下架 | `CART_409_03` | 该项失败，其余继续 |
| 规格已调整（选项 ID 不存在或组合非法） | `CART_409_01` | 该项失败，其余继续 |
| 订单数量超出单项上限 99（历史异常数据） | `CART_409_05` | 该项失败，其余继续 |
| 订单条目超过 100（历史异常数据） | `CART_409_04` | **整批失败**（下单侧本就限制 100 项，正常不会出现） |
| `selectionKey` 无法解析 | 客户端预判 | 该项直接进失败列表，不发请求 |

窗口停业之所以整批失败：清空后若只有部分菜写进去，购物车会进入学生无法预期的状态（原车没了、新车还不全）。

> 改成替换语义后，`CART_409_04`／`CART_409_05` 几乎不会再触发：订单本身的条目数 ≤100、数量 ≤99（`OrderCreateRequest` 的 `MAX_ITEM_COUNT`），而替换不累加。保留这两条判定只是为了兜住历史脏数据。

### 4.3 购物车已有内容怎么办：替换，且先确认

采用**替换**语义：清空本窗口购物车，再写入本次订单的菜。

**为什么不是追加**：再来一单的预期是"按上次那样再买一份"。追加会把两批意图混在一起——学生点了「再来一单」，结算页却冒出他之前选的其他菜，只能自己逐个删。"多买"是这里最不该出现的错误，因为多买要多付钱。

**但清空不能无条件、也不能过早**：

| 风险 | 做法 |
|---|---|
| 无条件清空会误删：学生可能正在本窗口挑菜，又顺手从历史单点了再来一单 | 本窗口非空时先返回 `CART_409_06` 并弹确认框，学生同意后才执行 |
| 核价前清空会丢车：窗口停业或全部菜下架时，原车被清、新车没加上 | 顺序固定为**先核价 → 至少 1 项可售 → 确认 → 同一 Lua 内"清空 + 写入"**；0 项可售直接失败返回，购物车一个字节不动 |

确认交互：服务端返回 `CART_409_06`，**条数直接写在提示文案里**（「购物车已有 2 个菜品，再来一单会替换为本单的菜品」）。之所以不单独返回 `existingItemCount` 字段：统一异常响应体是 `ApiResponse<Void>`，业务异常不带 data，改它要动全局异常处理器、影响所有服务；文案里带条数前端照样能完整展示，验收不受影响。学生确认后带 `confirmed=true` 重提。确认框只讲事实和动作，不解释设计理由。

> **存储层事实（说明清空不需要额外判断）**：购物车是**一个用户一个 Hash**（`cart:user:{userId}`），字段格式 `windowId:productId[:selectionKey]`（`CartRedisRepository#field`）。清空只删该窗口前缀的字段（`DELETE /cart/windows/{windowId}` → `clearWindow`），其他窗口的条目不受影响。C 方案从订单取 `windowId`，写入天然落在该窗口前缀内。系统没有"跨窗口购物车"概念，一笔订单只属于一个窗口。

> **这是一处行为变更，不是新增功能**：现有详情页的再来一单是**纯追加**（`pages/order/detail.uvue#reorder` 逐项 `addToCart`，无清空），本次把它的语义一并改为替换。验收时需单独确认旧入口的行为变化。

### 4.4 重复点击与并发

- 按钮在执行期间置 `disabled`，文案变「正在加入购物车…」。
- 每页维护一个 `reorderingOrderId`，同一时刻只允许一个订单在执行。
- **服务端做幂等**：客户端每次点击生成 `requestId`（UUID），服务端 `SETNX cart:reorder:{userId}:{requestId}`（TTL 60 秒）并把结果缓存 60 秒。重复提交返回首次结果，不重复写入。前端禁用只是体验层，**真正的防线在服务端**——网络重试、代理重发、多端同时点都绕不过它。
- 为什么不用 `orderId` 做去重键：同一订单隔天再点一次是正常需求，按 `orderId` 去重会把正常操作吃掉。
- 执行前后校验登录账号未切换、页面仍可见，避免把上一账号的菜加进新账号购物车（沿用详情页现有 `owner` 校验写法）。

### 4.5 价格变动

批量接口返回每项的**当前**单价与**订单快照**单价：

- 全部一致：不提示。
- 存在差异：结果反馈里加一句「3 个菜品价格有变动，以结算页为准」。

不做"按原价下单"——价格由服务端核价，客户端无法也不应锁定历史价。

---

## 五、接口设计（C 方案为默认形态，B 方案作备选）

### 5.0 C 方案端点（推荐）

```
POST /cart/orders/{orderId}/reorder
Content-Type: application/json

{
  "requestId": "9f2c1e0a-...",   // 客户端生成，防连点
  "confirmed": false             // 学生已同意替换本窗口购物车时为 true
}
```

服务端步骤（全部在 cart-service 内）：

1. **幂等闸门**：`SETNX cart:reorder:{userId}:{requestId}`，TTL 60 秒。键已存在时直接返回首次结果（响应缓存 60 秒），不重复写入。`requestId` 缺失直接 400。
2. `OrderServiceClient#getOrder(orderId)` 取订单 `windowId`、`status`、`items[productId, quantity, selectionKey, unitPrice, productName]`。
3. 状态闸门：`PENDING_PAYMENT` 拒（409 `CART_409_07`），其余放行；`items` 为空拒（数据异常）。
4. `selectionKey` → `optionIds`（`base` → 空），沿用既有拼装规则反解。
5. 调 `POST /internal/products/quote/batch-diagnostic`（§5.3 方式二），一次调用拿到逐项 `available` 与 `reason`。
6. **可售项为 0 → 直接失败返回**，购物车不动（此时若已清空就等于丢车）。
7. **替换确认闸门**：读本窗口现有条目数；>0 且 `confirmed != true` → 返回 409 `CART_409_06`，提示文案里带条数，**不写任何数据**。前端确认后用**新的 `requestId`** 重提（复用旧 `requestId` 会命中第 1 步缓存、拿回同一个 409）。
8. 单 Lua 脚本原子执行：**删除本窗口前缀的全部字段 → 写入可售项（数量=订单数量，`checked=true`）**。
9. 缓存结果并返回 `added[]`（含 `orderedUnitPrice` 与当前 `unitPrice`）、`failed[]`（含 `productName`、`reason`、`reasonText`）。

**为什么"清空"必须和"写入"在同一个脚本里**：分两步做（先 `DELETE /cart/windows/{id}` 再批量写）会留出一个"车是空的"的中间态，弱网断连或进程重启时学生就会看到空车、以为菜丢了；而且两次调用之间可能有别的加购插进来被误删。Lua 在 Redis 内串行执行，脚本内部完成"删前缀 + 写新行 + 校验上限"，失败整批不生效，原车保持在改动前的状态。

响应结构与 §5.1 的 B 方案响应一致，仅 `added[]` 多一个 `orderedUnitPrice` 字段用于前端提示"价格已变动"。

> 这一步**不要改 `OrderPurchasedItemVO`**。它是 record，增加组件会改变 canonical 构造器签名，`CartCleanupServiceImplTest`、`PurchaseVerifierTest`、`CartCleanupServiceImpl` 等既有调用点全部要跟着改；而清理与评价链路并不需要单价。
>
> 正确做法：在 `order-api` 新增一个独立投影 `OrderReorderSnapshotVO(orderId, windowId, status, items)` + `OrderReorderItem(productId, quantity, selectionKey, unitPrice, productName)`。形状与已有的 `OrderReviewSnapshotVO` 完全一致（它已经用 `status` + `OrderPurchasedItemVO` 的先例），`GET /orders/{orderId}` 的响应本来就含这些字段，`@JsonIgnoreProperties(ignoreUnknown = true)` 保证新增投影不影响任何旧调用方。**order-service 无需改动、无需发版。**

### 5.1 批量加购（B 方案，备选）

```
POST /cart/windows/{windowId}/items/batch
Content-Type: application/json

{
  "items": [
    { "productId": 12, "quantity": 1, "selectedOptionIds": [3, 7] },
    { "productId": 34, "quantity": 2, "selectedOptionIds": [] }
  ]
}
```

上限：一次最多 100 项（与商品服务批量核价上限一致），超过直接 400。

响应 200（注意：部分失败仍返回 200，因为主流程成功）：

```json
{
  "added": [
    { "productId": 12, "productName": "香辣鸡腿堡", "selectionKey": "3-7",
      "specificationText": "大份；加辣", "quantity": 1, "unitPrice": 12.00, "lineAmount": 12.00 },
    { "productId": 34, "productName": "冰可乐", "selectionKey": "base",
      "specificationText": "", "quantity": 2, "unitPrice": 3.00, "lineAmount": 6.00 }
  ],
  "failed": [
    { "productId": 56, "productName": "烤肠", "quantity": 1,
      "code": "CART_409_03", "message": "该菜品已下架或暂不可售，请刷新菜单" }
  ],
  "checkedAmount": 18.00
}
```

整批失败时返回 409 + 既有错误码（`CART_409_02` / `CART_409_04` / `CART_409_06`），响应体不带 `added`。B 方案的请求体同样需要 `confirmed` 字段，语义与 §5.0 第 7 步一致。

### 5.2 B 方案的服务端处理顺序（备选）

```
1. 校验 windowId、items 非空且 ≤100、每项 productId>0、quantity 在 1~99、
   selectedOptionIds 去重且 ≤10
2. 窗口可用性校验 → 不可用整批 409 CART_409_02
3. 一次宽松核价（§5.3 方式二），逐项拿 available + reason
   不可售项按 reason 映射到 CART_409_01 / CART_409_03 进 failed，其余进可写集合
4. 可写集合为空 → 直接失败返回，购物车不动
5. 替换确认闸门：本窗口现有条目数 >0 且 confirmed != true → 409 CART_409_06，不写入
6. 单 Lua 脚本原子执行：删除本窗口前缀 → 写入可写项（数量=请求数量，checked=true），
   脚本内重算并校验种类/数量上限
7. 返回 added / failed / checkedAmount
```

要点：

- **第 3 步是性能与正确性的关键**：不能用严格核价做差集，因为严格接口对规格非法整批 400，而 cart-service 的降级探测只在 ≤3 行生效（§5.3），5 菜的订单会整体误判。
- **第 4、5 步的顺序不能颠倒**：先判"有没有可写的"，再判"要不要确认替换"。反过来会变成"确认了却发现一道菜都加不上"，而学生的原车已经被清。
- **第 6 步的"删前缀"和"写新行"必须同脚本**，分开调用会留出空车中间态，断连时学生看到车空了。
- **第 6 步必须把写入行置为勾选**。替换语义下这些行都是新写入的，默认 `checked=true` 即可，不存在"沿用旧勾选"的问题——这也是替换比追加少一个坑的地方。

### 5.3 批量核价的既有行为（已核实，直接决定实现）

`ProductQuoteServiceImpl#quote()` 对批量请求的处理是**两种失败混在一起**的：

| 情况 | 现有行为 |
|---|---|
| 菜品已下架、售罄、分类停用 | **不报错，直接从 `quotes` 里省略** |
| 窗口/餐厅不可用 | 整批失败（`success=false` 或异常） |
| 规格非法（选项不属于该菜品、必选组为空、选项已停用、单价超上限） | **抛 400，整批失败** |
| 请求项重复或 ID 非法 | 抛 400，整批失败 |

因此批量加购有两种落地方式。**本方案采用方式二**，原因不是"更干净"，而是方式一在本场景会产生**错误结论**：

**方式一为什么在本场景不成立**：`CartServiceImpl#FALLBACK_LINE_LIMIT = 3`。现有"批量 400 → 降级逐项"的兜底，只在行数 ≤3 时逐行探测；超过 3 行时直接把**整窗所有行**标记为规格失效（`CartServiceImpl#queryWindowQuotes`，第 261 行）。这是为了避免"读一次购物车放大成 N 次 RPC"而做的取舍，对购物车读取可接受（学生重选即可），但放到再来一单上是错的：**一个 5 菜订单里只有 1 个规格失效，学生会被告知 5 个全部失败**。

两条替代路也不够好：取消 3 行上限、无限制逐行探测，最坏一次点击打出 100 次 RPC；改成"20 行上限"仍会在 21 菜订单上误判，且这个数字是拍出来的，不是规则。

**方式二（采用）**：商品服务新增 `POST /internal/products/quote/batch-diagnostic`，逐行返回 `{productId, selectionKey, available, reason, quote}`，`reason` 取值 `NOT_FOUND / DELISTED / SOLD_OUT / SPEC_INVALID / WINDOW_INACTIVE / CATEGORY_DISABLED`。一次调用拿到逐项结论，失败原因的口径统一由商品服务给出，cart-service 不再靠"差集 + 猜"还原原因。

**红线**：**不得修改现有 `POST /internal/products/quote` 的严格语义**。下单链路依赖它用 400 拒绝非法规格，宽松模式只能做成**独立入口**，不能做成同一接口的开关参数——开关一旦被下单链路误用，非法规格就会进订单。

代价：product-service 新增一个端点与一个响应 DTO，约 0.5 人日。

### 5.4 前端复用

新增 `common/reorder.uts`，把详情页的编排逻辑抽出来：

```
reorderFromOrder(order: CustomerOrder): Promise<ReorderOutcome>

ReorderOutcome = {
  added: Array<ReorderLine>,      // 成功项（含当前单价）
  failed: Array<ReorderFailure>,  // 失败项（含中文原因）
  priceChanged: number            // 与快照单价不同的项数
}
```

内部职责：`selectionKey` 反解 → 组装批量请求 → 调接口 → 合并客户端预判失败项。列表页与详情页共用，避免两份实现漂移。

---

## 六、交互与文案

### 6.1 入口位置

**列表页**（`pages/order/list.uvue`）：卡片底部一行，左侧现为「去支付 / 查看订单详情」，在其右侧增加「再来一单」文字按钮，`@click.stop` 阻止冒泡到卡片跳转。

- 仅当 `status != '待支付'` 时显示。
- 执行中变为「正在加入…」并禁用。
- 该行已有"实付 ¥x.xx"，新增按钮需控制宽度，避免挤压金额。

**详情页**（`pages/order/detail.uvue`）：保留现有按钮与位置，内部改为调用 `reorderFromOrder`。

### 6.2 替换确认框（动作前，不是结果）

本窗口购物车为空时不出现任何弹窗，直接替换并跳转；非空时先弹：

```
标题：替换购物车？
正文：购物车里有 2 个菜，再来一单会替换为本单的菜。
按钮：取消 / 替换
```

- 「取消」：什么都不做，停留原页，购物车保持原样。
- 「替换」：换一个新的 `requestId` 重提，成功后跳转结算页。
- 弹窗出现时机由服务端决定（`CART_409_06`），不由前端判断。原因：前端手里的购物车列表可能是旧的（另一台设备刚加过菜、或在店铺页加完没刷新），只有 cart-service 知道该窗口此刻真有几条。前端自己判断会导致"以为空车、实际被清空"的静默误删。

> 弹窗的作用只是把"清空"这件事从隐式变成显式，不改变服务端行为：服务端永远只做替换，不做追加。

### 6.3 结果反馈

| 结果 | 反馈 | 后续 |
|---|---|---|
| 全部成功 | 直接跳转结算页，不弹 toast | `navigateTo('/pages/order/confirm?windowId=…')` |
| 部分成功 | 确认框列出失败项，确认后跳转 | 学生可选择"仍去结算"或"取消" |
| 全部失败 | 留在原页，列表展示失败原因 | 不跳转，避免进入空购物车 |

确认框内容示例（只讲发生了什么、需要做什么）：

```
标题：2 个菜品未加入
正文：烤肠（该菜品已下架）
      冰可乐（规格已调整）
按钮：取消 / 继续结算
```

价格变动时在正文末尾追加一行：`部分菜品价格有变动，以结算页为准。`

### 6.4 文案约束

按项目约定，页面不出现"本功能用于…""此处采用…"之类说明；错误信息直接复用服务端 `message`（已是对学生可读的中文），不再二次包装。

---

## 七、前端改动清单

| 文件 | 改动 |
|---|---|
| `api/cart.uts` | 新增 `addCartItemsBatch(windowId, items)` 与 `BatchAddResult` 类型，解析 `added/failed/checkedAmount` |
| `common/reorder.uts` | 新增。反解 `selectionKey`、组装请求、合并预判失败、输出 `ReorderOutcome` |
| `pages/order/detail.uvue` | 删除第 229–296 行的内联逻辑，改调 `reorderFromOrder`；失败提示改为逐项列表 |
| `pages/order/list.uvue` | 卡片增加按钮；点击时先 `fetchOrder(orderId)` 取明细，再调 `reorderFromOrder`；新增 `reorderingOrderId` 状态 |
| `styles/` 或页面样式 | 列表卡片的按钮样式与金额占位 |

注意：`selectionOptionIds` 目前是 `detail.uvue` 的页面内函数，抽到 `common/reorder.uts` 后详情页删除本地副本，避免两处校验规则不一致。

---

## 八、后端改动清单（C 方案为主，B 方案差异并列）

| 模块 | 改动 |
|---|---|
| `cart-service` | `CartController` 新增 `POST /cart/orders/{orderId}/reorder`（C）；若走 B，则新增 `POST /cart/windows/{windowId}/items/batch` |
| `cart-service` | `CartService` 新增 `reorderByOrderId` / `addItemsBatch`，复用现有窗口校验、批量核价、种类与数量校验 |
| `cart-service` | 注入**已有** `OrderServiceClient`（`CartCleanupServiceImpl` 同款），不改 Feign 配置 |
| `cart-service` | 错误码沿用 `CART_409_01`～`CART_409_05`；新增 `CART_409_06`（购物车已有商品需确认替换）与 `CART_409_07`（订单状态不允许再来一单） |
| `order-api` | 新增独立投影 `OrderReorderSnapshotVO` + `OrderReorderItem`（含 `status`、`unitPrice`、`productName`）；**不改** `OrderPurchasedItemVO`，避免 record 构造器变更波及清理与评价链路 |
| `product-service` | 新增 `POST /internal/products/quote/batch-diagnostic`（逐项 `available` + `reason`），**不改**现有 `/internal/products/quote` |
| `product-api` | `ProductServiceClient` 增加对应方法，新增诊断响应 DTO |
| `order-service` | **不改**。投影字段在客户端反序列化，`@JsonIgnoreProperties(ignoreUnknown = true)` 保证新增字段不影响旧调用方 |

`cart-service` 不能靠现有严格核价完成逐项判定，原因在 §5.3：严格接口对规格非法是整批 400，而 cart-service 的降级探测只在 ≤3 行时生效，超过 3 行会把整窗标为失效。因此 `product-service` 的宽松入口是**必需项**，不是可选项；它必须是独立端点，不能给严格接口加开关参数。

---

## 九、验收清单

| 检查项 | 期望 |
|---|---|
| 列表页已完成订单 | 显示「再来一单」，点击后进入结算页，菜品与数量与历史单一致 |
| 列表页待支付订单 | 不显示按钮 |
| 详情页既有按钮 | 语义由追加改为替换；按钮位置与入口不变 |
| 订单含 3 个菜品，其中 1 个已下架 | 结算页只有 2 个菜；确认框列出下架菜品名称与原因 |
| **订单含 5 个菜品，其中 1 个规格失效** | 仅这 1 项失败并给出"规格已失效"，其余 4 项正常加入（这条专测方式一失效的那个坑：`FALLBACK_LINE_LIMIT = 3` 会让 5 项全判失败） |
| 订单含 21 个菜品，其中 2 个已下架 | 仅 2 项失败，其余 19 项加入；全程只调 1 次宽松核价 |
| 全部菜品下架 | 不跳转，原页展示全部失败项；**原购物车原样保留** |
| 窗口停业 | 整批失败，提示"该窗口已停业或不存在…"；**原购物车未被清空** |
| 规格已调整 | 该项失败，原因"所选规格已失效，请重新选择" |
| 本窗口购物车为空 | 直接替换成功，不弹确认框 |
| 本窗口购物车有 2 个菜，首次请求未带 `confirmed` | 返回 `CART_409_06` 并弹「购物车里有 2 个菜，再来一单会替换为本单的菜」；此时购物车**未被清空** |
| 同上，学生点「取消」 | 购物车保持原 2 个菜，不跳转 |
| 同上，学生点「替换」 | 购物车只剩本单的菜，原 2 个菜消失，跳转结算页 |
| 购物车已有同一菜同规格 2 份，再来一单数量 1 | 结果该菜为 **1 份**（替换，不累加） |
| 购物车中该菜曾被取消勾选 | 替换后为重新写入的行，参与结算（`checked=true`） |
| 订单菜品涨价 | 结算页显示新价，结果提示出现"价格有变动" |
| 连点两次按钮 | 第二次返回首次结果，购物车内容不翻倍（服务端 `requestId` 幂等，不依赖前端禁用） |
| 同一订单隔天再点一次 | 正常再执行一次替换（`requestId` 不同即视为新动作） |
| 确认后重提复用了旧 `requestId` | 命中幂等缓存，返回原来的 409；前端必须换新 `requestId` |
| 清空脚本执行失败（模拟） | 整批回滚，原购物车保持改动前状态，不出现空车 |
| 执行中切换账号 | 不再写入，不跳转 |
| 弱网中断（请求失败） | 提示请求失败，购物车不出现半单（单脚本原子提交） |
| 订单明细为空的历史单 | 不显示按钮 |

---

## 十、明确不做

| 项 | 原因 |
|---|---|
| 跳过购物车直接下单 | 价格、库存、窗口状态必须经 cart-service 核价；跳过等于复制一套核价逻辑 |
| 按订单原价下单 | 价格由服务端实时核定，历史价不可锁 |
| 复制原订单的优惠券与备注 | 券需重新校验可用性与门槛，备注应重新确认，静默带入容易下错单 |
| 列表接口补返回菜品明细 | 分页接口带明细会让每页 20 单都装配明细，读放大明显；点击时取一次详情更划算 |
| 跨窗口合并再来一单 | 一笔订单只属于一个窗口，合并会产生多窗口结算，现有确认页按单窗口设计 |
| 批量再来一单（多选历史订单） | 场景弱、冲突处理复杂（多窗口、多份同菜），投入产出比低 |
| 用 `orderId` 做去重键 | 同一订单本来就被允许再次再来一单（隔天再点一次是正常需求），用它去重会把正常操作吃掉。去重键只能用客户端 `requestId` |
| 给严格核价接口加"宽松"开关 | 下单链路依赖严格语义拒绝非法规格；开关一旦被误用，非法规格会进订单。宽松只能独立入口 |
| 追加模式（保留现有购物车再叠加） | 学生会多买、多付钱；且已存在行会保留原勾选状态，导致静默漏结算。替换语义把这两个问题一起消掉 |
| 无条件清空（不弹确认） | 学生可能正在本窗口挑菜，从历史单点击再来一单会误删其选择。非空时先确认 |

---

## 十一、工作量

| 阶段 | 内容 | 预估 |
|---|---|---|
| 1 | `order-api`：新增独立投影 `OrderReorderSnapshotVO` + `OrderReorderItem` | 0.2 人日 |
| 2 | `product-service`：新增 `quote/batch-diagnostic` + 响应 DTO，`ProductServiceClient` 增方法 | 0.5 人日 |
| 3 | `cart-service`：`reorder` 端点、状态闸门、`selectionKey` 反解、`requestId` 幂等与结果缓存、`CART_409_06` 替换确认闸门 | 0.9 人日 |
| 4 | `cart-service`：替换 Lua 脚本（删窗口前缀 + 写入 + 上限校验，同一脚本内完成）与单测 | 0.7 人日 |
| 5 | 前端：`api/cart.uts` + `common/reorder.uts` + 详情页改造 + 替换确认框 | 0.6 人日 |
| 6 | 前端：列表页入口、状态判断、结果反馈 | 0.3 人日 |
| 7 | 联调、真机（含弱网与连点）与验收 | 0.6 人日 |

合计约 **3.7 人日**（C 方案 + 方式二 + 服务端幂等 + 替换语义）。相比 v1 的 2.5 人日，多出来的 1.2 人日买的是四件确定的东西：5 菜订单不再误报全失败、连点不再翻倍、上限校验在并发下不被突破、学生不会因为追加语义多买多付。

---

## 十二、待确认

代码层面已按"取最优"定完，以下两项不是实现选择，需要产品或设计给结论：

1. **列表页按钮在 375pt 小屏的排布**。该行左侧已有"实付 ¥x.xx"，再加一个文字按钮会挤压金额；需要设计确认是缩字号、换行，还是把"再来一单"收到二级菜单。
2. **原单备注是否预填**。本文按"不预填、结算页重新填"设计；优惠券明确不沿用（需重新校验有效期、门槛、限领）。若要求预填备注，改一行前端即可。

> 原先的"结算页是否标记本次新增的菜"已因替换语义取消：替换后本窗口购物车只有本单的菜，不存在"分不清哪些是刚加的"。

---

**本文结论均来自静态阅读**：`pages/order/detail.uvue`、`pages/order/list.uvue`、`pages/order/confirm.uvue`、`api/cart.uts`、`api/order.uts`、`common/checkout.uts`；后端 `OrderController`、`OrderDetailVO`、`OrderItemVO`、`OrderServiceImpl#pageByUserId/getOrderDetailById/getUserBasic`、`ProductQuoteServiceImpl#selectionKey`、`CartServiceImpl#queryWindowQuotes`（`FALLBACK_LINE_LIMIT = 3`）、`CartRedisRepository#field`、`CartController`、`CartCleanupController`、`CartCleanupServiceImpl`、`cart-service/pom.xml`、`order-api` 的 `OrderServiceClient` / `OrderCartSnapshotVO` / `OrderReviewSnapshotVO` / `OrderPurchasedItemVO`、`ProductInternalController`（`POST /internal/products/quote`）、`ProductServiceClient`、`ProductQuoteRequest`（`MAX_PRODUCT_IDS = 100`）、`ProductQuoteItemRequest`（`@Size(max = 10)`）、`CartProperties`、`CartErrorCode`。

未做接口调用与真机验证；C 方案的可编译性、`@JsonIgnoreProperties` 对新增投影字段的实际反序列化效果、Lua 批量脚本的原子性，均未运行验证。

---

## 十三、实施记录（2026-12-11）

按本文 C 方案 + 方式二落地，未运行 Maven、未联调、未真机验证。

### 13.1 后端

| 模块 | 文件 | 改动 |
|---|---|---|
| `order-api` | `vo/OrderReorderItem.java`（新增） | 明细投影：productId、quantity、selectionKey、unitPrice、productName |
| `order-api` | `vo/OrderReorderSnapshotVO.java`（新增） | 订单投影：orderId、windowId、status、items |
| `order-api` | `client/OrderServiceClient.java` | 新增 `getOrderForReorder`，复用 `GET /orders/{orderId}` |
| `order-api` | `client/fallback/OrderServiceClientFallbackFactory.java` | 新方法的降级返回失败响应，不伪造空明细 |
| `product-api` | `dto/ProductQuoteDiagnosticRequest.java`（新增） | 窗口 + 逐行 items，行数上限 100 |
| `product-api` | `dto/ProductQuoteDiagnosticItem.java`（新增） | 单行：productId + selectedOptionIds |
| `product-api` | `dto/ProductQuoteDiagnosticResponse.java`（新增） | windowActive + 逐行结论 |
| `product-api` | `vo/ProductQuoteDiagnosticLine.java`（新增） | available / reason / reasonText / quote |
| `product-api` | `vo/ProductUnavailableReason.java`（新增） | NOT_FOUND、DELISTED、CATEGORY_DISABLED、SPEC_INVALID、INVALID_REQUEST、WINDOW_INACTIVE |
| `product-api` | `client/ProductServiceClient.java`、降级工厂 | 新增 `diagnoseQuote`，降级返回 503 而非"全部不可售" |
| `product-service` | `ProductQuoteService`、`ProductQuoteServiceImpl` | 新增 `diagnose`：逐行判定，规格复用 `quoteSelection`，捕获其业务异常转该行 SPEC_INVALID |
| `product-service` | `ProductInternalController` | 新增 `POST /internal/products/quote/batch-diagnostic`，不加 `@Valid` |
| `cart-service` | `error/CartErrorCode` | 新增 `CART_409_06`、`CART_409_07` |
| `cart-service` | `resources/redis/cart-replace-window.lua`（新增） | 删本窗口前缀 + 写新行 + 容量校验，同一脚本 |
| `cart-service` | `repository/CartRedisRepository` | 新增 `replaceWindow`，脚本返回码映射为业务异常 |
| `cart-service` | `dto/request/CartReorderRequest`、`vo/CartReorder*VO`（新增） | 请求与结果结构 |
| `cart-service` | `service/CartReorderService`、`impl/CartReorderServiceImpl`（新增） | 幂等、状态闸门、核价、确认闸门、替换 |
| `cart-service` | `controller/CartController` | 新增 `POST /cart/orders/{orderId}/reorder` |

### 13.2 前端

| 文件 | 改动 |
|---|---|
| `api/cart.uts` | 新增 `reorderCart` 与四个结果类型 |
| `common/reorder.uts`（新增） | `createReorderRequestId`、`reorderOrder`、结果状态归一、失败清单文案 |
| `pages/order/detail.uvue` | 删除逐项 `addToCart` 与 `selectionOptionIds`；改为调编排；新增替换确认与部分失败两个弹窗 |
| `pages/order/list.uvue` | 卡片新增「再来一单」入口（非待支付）、两个弹窗、结果提示 |
| `styles/order.css` | 新增 `.order-list-reorder` |

### 13.3 与设计稿的差异

1. **`CART_409_06` 不带 `existingItemCount` 字段**：统一异常响应体是 `ApiResponse<Void>`，业务异常不携带 data；改全局异常处理器会波及所有服务。改为把条数写进提示文案，前端原样展示，交互效果一致。
2. **核价不使用布隆过滤器**：`NOT_FOUND` 与 `DELISTED` 必须区分，布隆只能回答"一定不存在"。
3. **`ProductUnavailableReason` 无 `SOLD_OUT`**：核价链路本身不判断库存（库存在下单扣减时裁决），若在核价返回"售罄"会出现"核价说不能买、下单却能买"的矛盾。

### 13.4 未验证项

- 未运行 Maven，未编译；以下均为静态复核结论：新增 DTO/record 的 Jackson 反序列化、`OrderServiceClient` 双方法同路径的 Feign 契约、Lua 脚本在真实 Redis 中的执行与返回码。
- 未联调：`/internal/products/quote/batch-diagnostic` 的实际权限透传（`@PreAuthorize` 依赖客户端转发 Bearer）。
- 未真机：两个弹窗在小屏的排布、列表卡片底部一行加入「再来一单」后是否挤压金额。
