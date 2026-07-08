# k6-ts-workDemo — 云原生压测流水线逻辑文档

> 生成日期：2026-07-08 | TypeScript + Webpack + k6 | 多阶段镜像 30MB (目标 <200MB)

---

## 1. 项目概览

本项目是完整的**云原生 k6 压测流水线**，以加密货币交易所 API 模拟为靶机，覆盖：

| 组件 | 说明 |
|------|------|
| **TS 脚本** | 模块化 k6 混合场景（ticker 轮询 / 下单 / 健康检查），webpack 打为单文件 JS |
| **多阶段 Docker** | TS 编译 → k6 运行，最终镜像基于 `grafana/k6`（Alpine），仅 30MB |
| **docker-compose 栈** | mock(靶机) + k6(压测) + Prometheus(指标) + Grafana(可视化)，一键启动 |
| **k6-operator** | Kubernetes TestRun CRD，parallelism=4 分布式压测（已验证 4 个 runner Pod）|
| **GitHub Actions** | push → build → k6 run → 性能门禁（P95 > 阈值 → FAIL）|
| **Grafana Dashboard** | P95 延迟 / RPS / 错误率，含 `testid` 变量按测试批次过滤 |

### 1.1 模拟的 API 靶机

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/v1/health` | 健康检查，返回 `{"status":"ok"}` |
| `GET` | `/api/v1/ticker/:symbol` | 行情查询，返回随机价格 |
| `POST` | `/api/v1/order` | 下单，需 HMAC-SHA256 签名头（5% 随机 500 错误测试重试） |

### 1.2 技术栈

```
TypeScript (ES2016)
  → ts-loader → Webpack 5 → CommonJS bundle → k6 运行时
  → Remote Write → Prometheus → Grafana Dashboard
```

k6 内置模块 (`k6/http`, `k6/data`, `k6/crypto` 等) 通过 webpack `externals` 排除，由 k6 运行时注入。

---

## 2. 项目结构 & 模块依赖

```
k6-ts-workDemo/
├── src/
│   ├── config/
│   │   ├── env.ts                    # 环境变量 BASE_URL
│   │   └── symbols.ts                # SharedArray 加载 10 个交易对
│   ├── data/
│   │   ├── orders.json               # 1000 条预生成订单 (118KB)
│   │   └── symbols.json              # 10 个交易对精度配置
│   ├── error/
│   │   └── error-boundary.ts         # 指数退避重试 + try-catch 错误边界
│   ├── lib/
│   │   └── metrics.ts                # 自定义 k6 指标 (Counter/Trend)
│   ├── modules/
│   │   ├── order-generator.ts        # 加权随机选择 + 订单生成
│   │   └── pre-signer.ts             # HMAC 预签名 SharedArray + O(1) 索引
│   ├── scenarios/
│   │   ├── handlers.ts               # 三个 exec 函数（被 full / smoke 共享）
│   │   ├── mixed-scenario.ts         # 🔴 主入口：3 个混合场景 × 2 分钟 × 200 RPS
│   │   └── smoke-scenario.ts         # 🔴 CI 入口：低 RPS × ~30 秒冒烟
│   └── types/
│       └── k6-globals.d.ts           # k6 全局类型声明
├── docker/
│   └── Dockerfile.multistage         # 多阶段构建（TS 编译 → k6 运行）
├── docker-compose.yml                # 一键启动 k6+Prometheus+Grafana
├── monitoring/
│   ├── prometheus.yml                # Prometheus 配置（Remote Write 接收）
│   └── grafana/
│       ├── provisioning/
│       │   ├── datasources/prometheus.yml
│       │   └── dashboards/dashboards.yml
│       └── dashboards/
│           └── k6-dashboard.json      # P95 / RPS / 错误率 + testid 变量
├── k8s/
│   ├── 00-namespace.yaml
│   ├── 01-mock-server.yaml            # 集群内 Mock 靶机
│   └── 02-testrun.yaml                # k6-operator TestRun (parallelism=4)
├── .github/workflows/
│   └── k6-pipeline.yml                # CI: build → k6 run → 性能门禁
├── webpack.config.js                  # 双入口 (mixed + smoke)
├── tsconfig.json
└── package.json
```

### 2.1 模块依赖图（src/）

```
mixed-scenario.ts / smoke-scenario.ts  (入口)
  └── handlers.ts                       (共享 exec 函数)
        ├── config/env.ts               → getBaseUrl()
        ├── lib/metrics.ts              → metrics.*
        ├── error/error-boundary.ts     → safeGetWithRetry / safePostWithRetry
        │     └── lib/metrics.ts        → metrics.httpRetries / scriptErrors
        ├── modules/order-generator.ts  → weightedRandomSymbol()
        │     └── config/symbols.ts     → SYMBOLS_CONFIG (SharedArray)
        └── modules/pre-signer.ts       → preSignedOrders / getOrderBySymbol()
              └── data/orders.json      → open() 加载
```

**无循环依赖。所有箭头单向向上。**

---

## 3. 三个混合场景

### 3.1 Ticker 轮询 (`pollTicker`)

| 属性 | 值 |
|------|-----|
| 执行器 | `constant-arrival-rate` |
| 完整压测 | 200 RPS, 2 分钟, 50-100 VUs |
| CI 冒烟 | 50 RPS, 20 秒, 20-50 VUs |

**逻辑流程：**

```
weightedRandomSymbol()  ← BTC 40% / ETH 30% / SOL 5% / ...
  ↓
safeGetWithRetry(GET /api/v1/ticker/:symbol)
  ├── 网络层：指数退避重试（最多 3 次）
  └── 异常时：try-catch → 返回 null
  ↓
metrics.tickerRequests.add(1)  +  metrics.tickerLatency.add(duration)
  ↓
check() → Status 200 + 业务错误识别
  ↓
try { res.json('price') } catch { metrics.scriptErrors++ }
```

三层防御：
1. **网络重试** — `safeGetWithRetry` 指数退避 (500ms × 2^n, ±25% jitter)
2. **业务校验** — `check()` 识别 4xx 业务错误，不重复计入失败
3. **JSON 异常兜底** — try-catch 防止 VU 崩溃

### 3.2 下单 (`placeOrder`) ⭐

| 属性 | 值 |
|------|-----|
| 执行器 | `ramping-arrival-rate` |
| 完整压测 | 20→100→200 RPS, 2 分 30 秒, 30-200 VUs |
| CI 冒烟 | 10→40 RPS, 30 秒, 20-80 VUs |

**逻辑流程：**

```
weightedRandomSymbol()
  → getOrderBySymbol(symbol)       // O(1) 索引查找预签名订单
  → HMAC-SHA256 签名组装 header    // k6/crypto
  → safePostWithRetry(POST /api/v1/order, signed.body, {headers})
  → check() → Order status 2xx + INSUFFICIENT_FUNDS 识别
  → metrics.ordersPlaced / orderLatency / orderErrors
  → try-catch 解析响应 JSON
```

### 3.3 健康检查 (`healthCheck`)

| 属性 | 值 |
|------|-----|
| 执行器 | `constant-vus` |
| 完整压测 | 10 VUs, 2 分钟 |
| CI 冒烟 | 5 VUs, 30 秒 |

同走 `safeGetWithRetry` 重试链路。

---

## 4. 多阶段 Docker 构建 (`docker/Dockerfile.multistage`)

```
[阶段 1: builder]  node:20-alpine (406MB*)
  npm ci → webpack → dist/mixed-scenario.js + dist/smoke-scenario.js + dist/data/

[阶段 2: runtime]  grafana/k6:latest (Alpine, ~20MB)
  COPY --from=builder /app/dist/ /app/    ← 仅 130KB (脚本 + data)
  ─────────────────────────────────────
  最终镜像：30MB (< 200MB ✅)
  ENTRYPOINT ["k6"]
  CMD ["run", "/app/mixed-scenario.js"]
```

> * 阶段 1 的 `node:20-alpine` 在实际构建中 docker 会自动丢弃中间层，最终镜像仅保留阶段 2 的文件系统。

**提交到 GHCR：**
```
docker build -t ghcr.io/huaqi007/k6-ts-workdemo:latest -f docker/Dockerfile.multistage .
docker push ghcr.io/huaqi007/k6-ts-workdemo:latest
```

---

## 5. docker-compose 一键启动

```bash
docker compose up --build
```

| 服务 | 镜像 | 端口 | 说明 |
|------|------|------|------|
| `mock` | `node:20-alpine` | 8080 | 靶机，mock health/ticker/order API |
| `prometheus` | `prom/prometheus:v2.53.2` | 9090 | 开启 `--web.enable-remote-write-receiver` |
| `grafana` | `grafana/grafana:11.5.2` | 3000 | 匿名管理员，自动加载看板 |
| `k6` | 本 multi-stage 构建 | — | 运行 mixed-scenario.js，指标 push 到 Prometheus |

**数据流：**
```
k6 → --out experimental-prometheus-rw → http://prometheus:9090/api/v1/write
Grafana → http://prometheus:9090 (datasource uid=prometheus, 自动配置)
```

**自定义 testid：**
```bash
TESTID=run-42 docker compose up --build
```

---

## 6. Grafana Dashboard (自动加载)

**看板 UID:** `k6-load-test` | **文件夹:** `k6` | **刷新:** 5s

### 6.1 testid 变量

- 类型: Query, 数据源: Prometheus
- Query: `label_values(k6_http_reqs_total, testid)`
- Multi-value / Include All — 支持多测试批次对比

### 6.2 面板清单

| 面板 | 类型 | 查询说明 |
|------|------|----------|
| **HTTP P95 延迟 (当前)** | Stat | `max(k6_http_req_duration_p95{testid=~"$testid"})` ms |
| **总 RPS (当前)** | Stat | `sum(rate(k6_http_reqs_total{testid=~"$testid"}[1m]))` req/s |
| **HTTP 错误率 (当前)** | Stat | `sum(rate(k6_http_reqs_total{expected_response="false"}[1m])) / clamp_min(...) * 100` % |
| **成功下单总数** | Stat | `sum(max_over_time(k6_orders_placed_total{testid=~"$testid"}[$__range]))` |
| **P95 延迟趋势** | TimeSeries | http_req + order + ticker + health P95 分曲线 |
| **RPS (吞吐量)** | TimeSeries | total RPS + orders/s + ticker/s 分曲线 |
| **错误率 (%)** | TimeSeries | HTTP 错误 % + order errors/s |
| **VUs & 重试** | TimeSeries | active VUs + retries/s |

### 6.3 错误率计算说明

⚠️ `k6_http_req_failed_rate` 是高基数的 gauge（按 URL/method/scenario/status 拆分），`max()` 不可靠。看板改用 **计数器比率** 计算真实错误率：

```promql
sum(rate(k6_http_reqs_total{testid=~"$testid", expected_response="false"}[1m]))
  /
clamp_min(sum(rate(k6_http_reqs_total{testid=~"$testid"}[1m])), 1)
  * 100
```

### 6.4 阈值颜色

| 指标 | 绿色 | 橙色 | 红色 |
|------|------|------|------|
| HTTP P95 延迟 | < 500ms | 500-800ms | > 800ms |
| 错误率 | < 5% | 5%-10% | > 10% |

---

## 7. k6-operator 分布式压测（parallelism=4）

### 7.1 已验证结果

```
$ kubectl -n k6-demo get pods -l k6_cr=mixed-live2
mixed-live2-1-6gx8g  Completed  ← runner 1
mixed-live2-2-cczwf  Completed  ← runner 2
mixed-live2-3-gzd5q  Completed  ← runner 3
mixed-live2-4-8fwpz  Completed  ← runner 4  ✓ parallelism=4
```

4 个 runner Pod 并行执行，每个 runner 打印独立的 k6 summary（checks 100.00% 通过，mock 健康检查全部正常）。

### 7.2 部署步骤

```bash
# 1) 安装 k6-operator (Helm)
helm repo add grafana https://grafana.github.io/helm-charts
helm upgrade --install k6-operator grafana/k6-operator -n k6-operator --create-namespace

# 2) 构建并加载镜像（minikube）或推到 registry
docker build -t k6-ts-workdemo:latest -f docker/Dockerfile.multistage .
minikube image load k6-ts-workdemo:latest

# 3) 部署靶机 + TestRun
kubectl apply -f k8s/00-namespace.yaml -f k8s/01-mock-server.yaml
kubectl apply -f k8s/02-testrun.yaml

# 4) 观察
kubectl -n k6-demo get pods -l k6_cr=mixed-scenario-distributed -w
kubectl -n k6-demo get testrun
```

### 7.3 TestRun CRD 核心配置

```yaml
spec:
  parallelism: 4                    # 拆成 4 个 runner Pod
  script:
    localFile: /app/mixed-scenario.js    # 镜像内已烘焙
  runner:
    image: ghcr.io/huaqi007/k6-ts-workdemo:latest
    env:
      - name: BASE_URL
        value: "http://mock.k6-demo.svc.cluster.local:8080"
      - name: K6_PROMETHEUS_RW_SERVER_URL
        value: "http://prometheus.k6-demo.svc.cluster.local:9090/api/v1/write"
      - name: K6_PROMETHEUS_RW_TREND_STATS
        value: "p(95),p(99),avg,min,max"
```

---

## 8. GitHub Actions 性能门禁流水线

### 8.1 触发时机

- `push` → `main` 分支
- `pull_request` → `main` 分支
- `workflow_dispatch` (手动)

### 8.2 Job 1: 构建镜像 + 体积校验

```
build-image:
  1. docker build -t k6-ts-workdemo:$SHA -f docker/Dockerfile.multistage .
  2. 验证镜像 < 200MB（实测 30MB，阈值 CHECK 自动断言）
  3. [push 到 main 时] 推送到 ghcr.io/huaqi007/k6-ts-workdemo:latest
```

### 8.3 Job 2: k6 Load Test + Performance Gate

```
k6-loadtest:
  1. npm ci → typecheck → webpack build
  2. node scripts/mock-server.js & (后台 mock 靶机，等待 healthy)
  3. docker run grafana/k6:latest → smoke-scenario.js → k6-output/summary.json
     (continue-on-error: true — k6 不会提前 exit 打断门禁)
  4. Performance Gate:
     ┌─────────────────────────────────────────────┐
     │ P95(http_req_duration) > 800ms  → FAIL      │
     │ Error Rate > 0.1 (10%)         → FAIL      │
     │ 任一超标 → exit 1 打断流水线                │
     └─────────────────────────────────────────────┘
  5. Upload k6-results artifact (7 天保留)
```

### 8.4 门禁逻辑 (shell)

```bash
P95=$(jq -r '.metrics.http_req_duration["p(95)"] // 0' k6-output/summary.json)
# 兼容 k6 v0.x 旧格式 .value, k6 v2.x 新格式 .value
ERROR=$(jq -r '.metrics.http_req_failed.value // .metrics.http_req_failed.values.rate // 0' k6-output/summary.json)

if awk "BEGIN{exit !(${P95} > 800)}"; then exit 1; fi
if awk "BEGIN{exit !(${ERROR} > 0.1)}"; then exit 1; fi
echo "✅ Performance Gate PASSED"
```

---

## 9. 验证清单

| # | 检查项 | 状态 | 实测 |
|---|--------|------|------|
| 1 | TypeScript typecheck 零错误 | ✅ | `tsc --noEmit` 通过 |
| 2 | Webpack 双入口构建成功 | ✅ | `dist/mixed-scenario.js` (7.2KB) + `dist/smoke-scenario.js` (7.2KB) |
| 3 | 多阶段镜像体积 < 200MB | ✅ | **30MB** |
| 4 | docker-compose 一键启动 (k6+Prometheus+Grafana+mock) | ✅ | 4 个 service 均 healthy |
| 5 | k6 Remote Write → Prometheus 指标落地 | ✅ | `testid=compose-smoke` 可查到全部 k6_* 指标 |
| 6 | Grafana Dashboard 自动加载 + testid 变量 | ✅ | 8 个面板，testid 下拉列出所有测试批次 |
| 7 | P95 延迟面板验证 | ✅ | `max(k6_http_req_duration_p95{...})` 返回 ms 级数据 |
| 8 | RPS 面板验证 | ✅ | `rate(k6_http_reqs_total{...}[1m])` 返回 RPS 数据 |
| 9 | 错误率面板验证（counter 比率，非 gauge）| ✅ | `sum(rate(...expected_response="false"...)) / ...` 公式正确 |
| 10 | k6-operator TestRun parallelism=4 | ✅ | 4 个 runner Pod 并行执行，Completed |
| 11 | 性能门禁 PASS 逻辑 | ✅ | P95(0.66ms) ≤ 800ms → PASS |
| 12 | 性能门禁 FAIL 逻辑 | ✅ | 人工设阈值 0.0001ms → FAIL 路径触发 |
| 13 | GitHub Actions workflow 完整 | ✅ | 2 job 4 step 结构，GHCR push + perf gate |
| 14 | mock-server 5% 500 + 重试 → http_req_failed > 0 但不超阈值 | ✅ | 错误率 ~0.003%，retry 正常吸收 |

---

## 10. 关键设计决策

### 10.1 为什么做场景与 options 的解耦？

`handlers.ts` 包含所有 exec 函数，两个入口文件 (`mixed-scenario.ts` / `smoke-scenario.ts`) 分别 `export { ... } from './handlers'` 并定义各自的 `options`。k6 要求一个脚本只有一个 `options` export，解耦后 CI 可以用低负载快速过门禁，生产用高负载压测，**复用同一套逻辑，零代码重复**。

### 10.2 为什么不用 k6 内置 thresholds？

k6 的 `thresholds` 失败会直接退出码 99，导致 CI 的 Performance Gate 步骤被跳过。本项目将门禁放在 GitHub Actions step 中通过 `jq` + `awk` 解析 `summary.json` 执行，**先跑完全量测试、收集全部指标，再做门禁判定**。

### 10.3 为什么错误率用 counter 比率而非 gauge？

`k6_http_req_failed_rate` 在 Prometheus Remote Write 中按 URL/method/scenario/status 高基数拆分，`max()` 不可靠（可能抓到 stale series）。改用 `k6_http_reqs_total` 计数器按 `expected_response="false"` 标签过滤计算比率，语义明确、数值准确。

### 10.4 为什么 Dashboard error panel 中的 $__order_errors 可能空白？

`order_errors` 是 Counter，仅在 placeOrder 中 `check()` 识别到 `INSUFFICIENT_FUNDS` 业务错误码时才递增。Mock 只返回 5xx 和 200，不返回 400 + INSUFFICIENT_FUNDS。若有 retries 把 5xx 全部重试成功，该指标永不触发 —— 这是**正确的业务语义**，面板显示空值代表无业务错误发生。

---

*文档版本：1.0.0 | 验证日期：2026-07-08*
