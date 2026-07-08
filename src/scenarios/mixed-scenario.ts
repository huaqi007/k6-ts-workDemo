/**
 * mixed-scenario.ts — 完整混合场景压测入口（主入口）
 * ============================================================================
 * 场景组合：
 *   ticker_poll  — constant-arrival-rate 200 RPS（加权随机轮询多个交易对）
 *   order_flow   — ramping-arrival-rate 20→100→200 RPS（预签名下单）
 *   health_check — constant-vus 10 并发（健康检查）
 *
 * ⚠️ k6 内置 thresholds 已移除：性能门禁统一由 CI 的 Performance Gate 步骤执行，
 *    避免 k6 内置阈值先触发退出码 99，导致 CI 门禁步骤被跳过。
 */

export { pollTicker, placeOrder, healthCheck } from './handlers';

export const options = {
  scenarios: {
    ticker_poll: {
      executor: 'constant-arrival-rate',
      rate: 200,
      timeUnit: '1s',
      duration: '2m',
      preAllocatedVUs: 50,
      maxVUs: 100,
      exec: 'pollTicker',
    },
    order_flow: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 30,
      maxVUs: 200,
      stages: [
        { target: 100, duration: '30s' },
        { target: 200, duration: '1m' },
        { target: 200, duration: '1m' },
      ],
      exec: 'placeOrder',
    },
    health_check: {
      executor: 'constant-vus',
      vus: 10,
      duration: '2m',
      exec: 'healthCheck',
    },
  },
};
