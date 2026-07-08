# Grafana Dashboard 配置指南

## 自动配置（已内置，无需手动操作）

`docker compose up -d` 启动后，Grafana 自动完成以下两步：

---

### 1. 数据源：Prometheus

**配置文件：** `monitoring/grafana/provisioning/datasources/prometheus.yml`

```yaml
datasources:
  - name: Prometheus
    uid: prometheus
    type: prometheus
    access: proxy
    url: http://prometheus:9090
    isDefault: true
```

Uid 固定为 `prometheus`，看板中所有面板通过该 uid 引用数据源。

---

### 2. 看板：k6 Load Test

**配置文件：** `monitoring/grafana/provisioning/dashboards/dashboards.yml`

```yaml
providers:
  - name: k6-dashboards
    folder: k6
    type: file
    options:
      path: /var/lib/grafana/dashboards
```

**看板文件：** `monitoring/grafana/dashboards/k6-dashboard.json`

---

### 3. 访问看板

| 地址 | 说明 |
|------|------|
| `http://localhost:3000` | Grafana 首页，匿名管理员免登录 |
| `Dashboards` → `k6` → `k6 Load Test — P95 / RPS / Error Rate` | 直接进入看板 |
| `http://localhost:3000/d/k6-load-test` | 看板直链 |

---

## 看板结构

| 面板 | 类型 | PromQL |
|------|------|--------|
| **HTTP P95 延迟** | Stat (ms) | `max(k6_http_req_duration_p95{testid=~"$testid"})` |
| **总 RPS** | Stat (req/s) | `sum(rate(k6_http_reqs_total{testid=~"$testid"}[1m]))` |
| **错误率** | Stat (%) | `sum(rate(k6_http_reqs_total{testid=~"$testid", expected_response="false"}[1m])) / clamp_min(sum(rate(k6_http_reqs_total{testid=~"$testid"}[1m])), 1) * 100` |
| **成功下单总数** | Stat | `sum(max_over_time(k6_orders_placed_total{testid=~"$testid"}[$__range]))` |
| **P95 延迟趋势** | TimeSeries (ms) | http_req / order / ticker / health 四条 P95 曲线 |
| **RPS 吞吐量** | TimeSeries (req/s) | total RPS / orders/s / ticker/s 分曲线 |
| **错误率趋势** | TimeSeries (%) | HTTP 错误率 + order errors/s |
| **VUs & 重试** | TimeSeries | active VUs + retries/s |

---

## testid 变量

顶部 `Test ID` 下拉框，支持多选和全选：

| 属性 | 值 |
|------|-----|
| 类型 | Query (Prometheus) |
| Query | `label_values(k6_http_reqs_total, testid)` |
| 多选 | 是 |
| 包含全选 | 是 |

不同 `testid` 对应不同压测批次，可在 k6 命令中指定：

```bash
# 默认 testid=demo
docker compose up -d --build

# 自定义 testid
TESTID=run-42 docker compose up -d --build
```

---

## 手动配置（不使用自动 provision 时）

### 添加数据源

1. 左侧齿轮 ⚙️ → `Data sources`
2. `Add data source` → 选择 `Prometheus`
3. Connection URL 填写 `http://prometheus:9090`
4. 点击 `Save & test`

### 导入看板

1. 左侧 `+` → `Import dashboard`
2. 点击 `Upload dashboard JSON file`
3. 选择 `monitoring/grafana/dashboards/k6-dashboard.json`
4. 数据源选择 `Prometheus`
5. 点击 `Import`

---

## 看板详解（图中框框对应关系）

打开 `http://localhost:3000/d/k6-load-test` 后：

```
┌─────────────┬─────────────┬──────────────┬─────────────┐
│ HTTP P95    │   总 RPS     │  HTTP 错误率  │  成功下单     │
│ 延迟 (ms)   │   (req/s)   │    (%)       │   总数       │
│   Stat      │    Stat     │    Stat      │   Stat       │
│  绿色<500   │             │  绿色<5%     │             │
└─────────────┴─────────────┴──────────────┴─────────────┘

┌─────────────────────────┐  ┌─────────────────────────┐
│    P95 延迟趋势 (ms)     │  │     RPS 吞吐量 (req/s)   │
│  ── http_req    ── order │  │ ── total    ── ticker/s │
│  ── ticker     ── health │  │ ── orders/s            │
│       TimeSeries         │  │       TimeSeries        │
└─────────────────────────┘  └─────────────────────────┘

┌─────────────────────────┐  ┌─────────────────────────┐
│    错误率趋势 (%)        │  │    VUs & 重试            │
│  ── HTTP error %        │  │ ── active VUs           │
│  ── order errors/s      │  │ ── retries/s            │
│       TimeSeries         │  │       TimeSeries        │
└─────────────────────────┘  └─────────────────────────┘
```

---

## 数据链路

```
k6 容器                              Prometheus                    Grafana
──────                               ──────────                    ───────
k6 run mixed-scenario.js
  --out prometheus-rw ───push──────→ /api/v1/write ───存储──────→ 查询 PromQL
  --tag testid=demo                  时序 k6_* 指标                 渲染面板
```

---

## 常见问题

**Q: 看板显示 "No data" 怎么办？**

检查数据链路：
```bash
# 1) Prometheus 是否收到指标
curl -s 'http://localhost:9090/api/v1/label/__name__/values' | jq -r '.data[]' | grep '^k6_' | head

# 2) testid 是否存在
curl -s 'http://localhost:9090/api/v1/label/testid/values' | jq '.data'

# 3) 时间范围是否正确（默认最近 15 分钟，如果压测超过 15 分钟前会显示 No data）
```

**Q: 错误率面板显示 100%？**

这是旧版看板的一个问题。正确面板用的是 counter 比率公式而非 `k6_http_req_failed_rate` gauge。如果手动导入的看板是旧版的，请确保错误率面板使用以下 PromQL：

```promql
sum(rate(k6_http_reqs_total{testid=~"$testid", expected_response="false"}[1m]))
  /
clamp_min(sum(rate(k6_http_reqs_total{testid=~"$testid"}[1m])), 1)
  * 100
```
