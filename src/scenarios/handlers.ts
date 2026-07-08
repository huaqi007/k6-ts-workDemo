/**
 * handlers.ts — 三个混合场景的执行函数（被 full / smoke 两个入口共享）
 * ============================================================================
 * 场景执行函数与 options 解耦：
 *   - mixed-scenario.ts  → 完整压测（2 分钟，200 RPS）
 *   - smoke-scenario.ts  → CI 冒烟（~30 秒，低 RPS），复用同一套 exec 函数
 *
 * 三层防御：
 *   1. safeGetWithRetry / safePostWithRetry —— 网络层指数退避重试
 *   2. check() —— 业务层状态校验（识别 4xx 业务错误）
 *   3. try-catch —— JSON 解析兜底，任何异常都不崩 VU
 */

import { check } from 'k6';
import { getBaseUrl } from '../config/env';
import { metrics } from '../lib/metrics';
import { safeGetWithRetry, safePostWithRetry } from '../error/error-boundary';
import { weightedRandomSymbol } from '../modules/order-generator';
import { preSignedOrders, getOrderBySymbol } from '../modules/pre-signer';

const BASE_URL = getBaseUrl();

// ============================================================================
// 场景 A：Ticker 轮询（加权随机交易对）
// ============================================================================
export function pollTicker(): void {
  const symbol = weightedRandomSymbol();

  // 🛡️ 第 1 层：安全 GET（指数退避重试 + try-catch）
  const res = safeGetWithRetry(`${BASE_URL}/api/v1/ticker/${symbol}`);
  if (!res) return;

  metrics.tickerRequests.add(1);
  metrics.tickerLatency.add(res.timings.duration);

  // 🛡️ 第 2 层：业务校验
  const isSuccess = check(res, {
    'Status is 200': (r) => r.status === 200,
    'No business error': (r) => {
      if (
        r.status === 400 &&
        r.body != null &&
        typeof r.body === 'string' &&
        r.body.includes('INSUFFICIENT_FUNDS')
      ) {
        metrics.orderErrors.add(1);
        return false;
      }
      return r.status === 200;
    },
  });

  if (!isSuccess) return;

  // 🛡️ 第 3 层：业务数据解析（try-catch 兜底）
  try {
    const price = res.json('price');
    void price;
  } catch (e) {
    metrics.scriptErrors.add(1);
    console.error(`[pollTicker] JSON 解析失败: ${e}`);
  }
}

// ============================================================================
// 场景 B：下单（预签名 + 加权随机 + 安全 POST）
// ============================================================================
export function placeOrder(): void {
  const symbol = weightedRandomSymbol();

  let signed = getOrderBySymbol(symbol);
  if (!signed) {
    signed = preSignedOrders[Math.floor(Math.random() * preSignedOrders.length)];
  }

  const headers = {
    'Content-Type': 'application/json',
    'X-API-Key': signed.apiKey,
    'X-Timestamp': String(signed.timestamp),
    'X-Signature': signed.signature,
  };

  const res = safePostWithRetry(`${BASE_URL}/api/v1/order`, signed.body, { headers });
  if (!res) return;

  const isSuccess = check(res, {
    'Order status 2xx': (r) => r.status === 200 || r.status === 201,
    'No business error': (r) => {
      if (r.status === 400) {
        try {
          const body = r.json();
          if (
            body &&
            typeof body === 'object' &&
            'code' in body &&
            (body as any).code === 'INSUFFICIENT_FUNDS'
          ) {
            metrics.orderErrors.add(1);
            return false;
          }
        } catch (_) {
          /* JSON 解析失败，继续正常判断 */
        }
      }
      return r.status === 200 || r.status === 201;
    },
  });

  if (isSuccess) {
    metrics.ordersPlaced.add(1);
  } else {
    metrics.orderErrors.add(1);
  }
  metrics.orderLatency.add(res.timings.duration);

  try {
    const _body = res.json();
    void _body;
  } catch (e) {
    metrics.scriptErrors.add(1);
    console.error(`[placeOrder] JSON 解析失败: ${e}`);
  }
}

// ============================================================================
// 场景 C：健康检查
// ============================================================================
export function healthCheck(): void {
  const res = safeGetWithRetry(`${BASE_URL}/api/v1/health`);
  if (!res) return;

  metrics.healthChecks.add(1);
  metrics.healthLatency.add(res.timings.duration);

  check(res, { 'Health check 200': (r) => r.status === 200 });
}
