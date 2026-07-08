/**
 * smoke-scenario.ts — CI 冒烟压测入口（短时低压）
 * ============================================================================
 * 与 mixed-scenario.ts 复用同一套 exec 函数（handlers.ts），
 * 仅缩短时长、降低速率，让 GitHub Actions 能在 ~40 秒内跑完并产出门禁指标。
 *
 * 场景组合：
 *   ticker_poll  — constant-arrival-rate 50 RPS × 20s
 *   order_flow   — ramping-arrival-rate 10→40 RPS × 30s
 *   health_check — constant-vus 5 并发 × 30s
 */

export { pollTicker, placeOrder, healthCheck } from './handlers';

export const options = {
  scenarios: {
    ticker_poll: {
      executor: 'constant-arrival-rate',
      rate: 50,
      timeUnit: '1s',
      duration: '20s',
      preAllocatedVUs: 20,
      maxVUs: 50,
      exec: 'pollTicker',
    },
    order_flow: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 20,
      maxVUs: 80,
      stages: [
        { target: 40, duration: '15s' },
        { target: 40, duration: '15s' },
      ],
      exec: 'placeOrder',
    },
    health_check: {
      executor: 'constant-vus',
      vus: 5,
      duration: '30s',
      exec: 'healthCheck',
    },
  },
};
