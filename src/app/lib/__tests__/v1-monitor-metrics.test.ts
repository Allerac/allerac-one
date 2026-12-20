/** @jest-environment node */

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('@/app/api/v1/monitor/_lib', () => ({
  requireMonitorAdmin: jest.fn(),
}));

import pool from '@/app/clients/db';
import { requireMonitorAdmin } from '@/app/api/v1/monitor/_lib';
import { GET as getMonitorMetrics } from '@/app/api/v1/monitor/metrics/route';

const mockQuery = pool.query as jest.Mock;
const mockAdmin = requireMonitorAdmin as jest.Mock;

describe('GET /api/v1/monitor/metrics (days and custom from/to range)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockAdmin.mockReset();
    mockAdmin.mockResolvedValue({ id: 'admin-1', isAdmin: true });
    mockQuery.mockResolvedValue({ rows: [{}] });
  });

  test('passes through 404 when requireMonitorAdmin blocks (traces flag off)', async () => {
    mockAdmin.mockResolvedValue(new Response(null, { status: 404 }));
    const res = await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb&from=2026-12-01&to=2026-12-20'));
    expect(res.status).toBe(404);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('rejects invalid from/to format or inverted range with 400', async () => {
    const r1 = await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb&from=12-01-2026'));
    expect(r1.status).toBe(400);

    const r2 = await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb&to=bad'));
    expect(r2.status).toBe(400);

    const r3 = await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb&from=2026-12-20&to=2026-12-01'));
    expect(r3.status).toBe(400);
  });

  test('supports preset days parameter (1, 7, 30)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ n: '4' }] })
      .mockResolvedValueOnce({ rows: [{ spend_window: '0.12', spend_30d: '0.50' }] })
      .mockResolvedValueOnce({ rows: [{ total: '4', errs: '1', avg_ms: '120', p95_ms: '250' }] })
      .mockResolvedValueOnce({ rows: [{ n: '2' }] })
      .mockResolvedValueOnce({ rows: [{ day: '2026-12-20', n: '4' }] })
      .mockResolvedValueOnce({ rows: [{ day: '2026-12-20', usd: '0.12' }] })
      .mockResolvedValueOnce({ rows: [{ day: '2026-12-20', avg_ms: '120', errs: '1' }] });

    const res = await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb&days=30'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.metrics.days).toBe(30);
    expect(body.data.metrics.from).toBeNull();
    expect(body.data.metrics.to).toBeNull();
    expect(body.data.metrics.conversations).toBe(4);
    expect(body.data.metrics.spendWindowUsd).toBe(0.12);
    expect(mockQuery.mock.calls[0][1]).toEqual(['alleracweb', 30]);
  });

  test('supports custom from/to range in server time zone', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ n: '3' }] })
      .mockResolvedValueOnce({ rows: [{ spend_window: '0.05', spend_30d: '0.50' }] })
      .mockResolvedValueOnce({ rows: [{ total: '3', errs: '0', avg_ms: '80', p95_ms: '110' }] })
      .mockResolvedValueOnce({ rows: [{ n: '0' }] })
      .mockResolvedValueOnce({ rows: [{ day: '2026-12-15', n: '3' }] })
      .mockResolvedValueOnce({ rows: [{ day: '2026-12-15', usd: '0.05' }] })
      .mockResolvedValueOnce({ rows: [{ day: '2026-12-15', avg_ms: '80', errs: '0' }] });

    const res = await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb&from=2026-12-10&to=2026-12-18'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.metrics.days).toBeNull();
    expect(body.data.metrics.from).toBe('2026-12-10');
    expect(body.data.metrics.to).toBe('2026-12-18');
    expect(body.data.metrics.conversations).toBe(3);
    expect(mockQuery.mock.calls[0][0]).toContain('AT TIME ZONE $4');
    expect(mockQuery.mock.calls[0][1].slice(0, 3)).toEqual(['alleracweb', '2026-12-10', '2026-12-18']);
  });
});
