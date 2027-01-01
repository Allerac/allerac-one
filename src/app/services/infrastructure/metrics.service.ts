// Metrics service for tracking API calls, tokens usage, and performance

import { currentKeyAttribution } from '@/app/lib/v1-attribution';
import { currentReleaseContext } from '@/app/lib/v1-releases';
import pool from '@/app/clients/db';
import { catalogRates, isFreeProvider, type PriceSource } from '@/app/services/llm/pricing';

export interface ApiLogEntry {
  api_name: string;
  endpoint?: string;
  method?: string;
  user_id?: string;
  session_id?: string;
  response_time_ms?: number;
  status_code?: number;
  success: boolean;
  error_message?: string;
  error_type?: string;
  metadata?: Record<string, any>;
}

export interface TokenUsageEntry {
  model: string;
  provider: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd?: number;
  user_id?: string;
  session_id?: string;
  conversation_id?: string;
  metadata?: Record<string, any>;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  usage_estimated?: boolean;
  /** priced | unpriced | free (see services/llm/pricing.ts). */
  cost_status?: string;
  /** What the call was for (see LLMPurpose in services/llm/usage-normalize.ts). */
  purpose?: string;
  domain_slug?: string;
}

export class MetricsService {
  /**
   * Log an API call with timing and status information
   */
  async logApiCall(entry: ApiLogEntry): Promise<void> {
    try {
      await pool.query(
        `INSERT INTO api_logs (
          api_name, endpoint, method, user_id, session_id,
          response_time_ms, status_code, success, error_message, error_type, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          entry.api_name,
          entry.endpoint,
          entry.method || 'POST',
          entry.user_id,
          entry.session_id,
          entry.response_time_ms,
          entry.status_code,
          entry.success,
          entry.error_message,
          entry.error_type,
          entry.metadata || {}
        ]
      );
    } catch (err) {
      // Don't throw - metrics logging should not break the app
      console.error('Exception while logging API call:', err);
    }
  }

  /**
   * Log token usage for LLM calls
   */
  async logTokenUsage(entry: TokenUsageEntry): Promise<void> {
    // V1 per-key attribution (migration 166), only inside an attributed API request.
    const attribution = currentKeyAttribution();
    // V1 preview runs are tagged as test usage (migration 166 column).
    const previewTest = typeof currentReleaseContext()?.previewInstructions === 'string';
    const attributionColumns = attribution ? ', api_key_id, usage_source' : previewTest ? ', usage_source' : '';
    const attributionValues = attribution ? ', $18, $19' : previewTest ? ', $18' : '';
    try {
      await pool.query(
        `INSERT INTO tokens_usage (
          model, provider, prompt_tokens, completion_tokens, total_tokens,
          estimated_cost_usd, user_id, session_id, conversation_id, metadata,
          cache_read_tokens, cache_write_tokens, reasoning_tokens, usage_estimated,
          cost_status, purpose, domain_slug${attributionColumns}
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17${attributionValues})`,
        [
          entry.model,
          entry.provider,
          entry.prompt_tokens,
          entry.completion_tokens,
          entry.total_tokens,
          entry.estimated_cost_usd,
          entry.user_id,
          entry.session_id,
          entry.conversation_id,
          entry.metadata || {},
          entry.cache_read_tokens ?? 0,
          entry.cache_write_tokens ?? 0,
          entry.reasoning_tokens ?? 0,
          entry.usage_estimated ?? false,
          entry.cost_status ?? null,
          entry.purpose ?? null,
          entry.domain_slug ?? null,
          ...(attribution ? [attribution.apiKeyId, previewTest ? 'test' : attribution.source] : previewTest ? ['test'] : []),
        ]
      );
    } catch (err) {
      console.error('Exception while logging token usage:', err);
    }
  }

  /**
   * Wrapper for API calls with automatic metrics tracking
   */
  async trackApiCall<T>(
    apiName: string,
    operation: () => Promise<T>,
    options?: {
      endpoint?: string;
      method?: string;
      userId?: string;
      sessionId?: string;
      metadata?: Record<string, any>;
    }
  ): Promise<T> {
    const startTime = Date.now();
    let success = true;
    let statusCode: number | undefined;
    let errorMessage: string | undefined;
    let errorType: string | undefined;

    try {
      const result = await operation();
      statusCode = 200; // Assume success
      return result;
    } catch (error: any) {
      success = false;
      statusCode = error.status || error.statusCode || 500;
      errorMessage = error.message || String(error);
      errorType = error.name || error.constructor?.name || 'Error';
      throw error; // Re-throw the error
    } finally {
      const responseTime = Date.now() - startTime;

      // Log asynchronously without awaiting
      this.logApiCall({
        api_name: apiName,
        endpoint: options?.endpoint,
        method: options?.method,
        user_id: options?.userId,
        session_id: options?.sessionId,
        response_time_ms: responseTime,
        status_code: statusCode,
        success,
        error_message: errorMessage,
        error_type: errorType,
        metadata: options?.metadata,
      }).catch(err => console.error('Failed to log metrics:', err));
    }
  }

  async getTokenStatsByModel(hours: number = 24, useCurrentMonth: boolean = false): Promise<Array<{
    model: string;
    provider: string;
    total_tokens: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_requests: number;
    estimated_cost_usd: number;
  }>> {
    try {
      let timeFilter = `timestamp >= NOW() - INTERVAL '${hours} hours'`;
      if (useCurrentMonth) timeFilter = "timestamp >= date_trunc('month', NOW())";

      const res = await pool.query(
        `SELECT
           model,
           provider,
           COALESCE(SUM(total_tokens), 0)       AS total_tokens,
           COALESCE(SUM(prompt_tokens), 0)      AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)  AS completion_tokens,
           COUNT(*)                             AS total_requests,
           COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
           COUNT(*) FILTER (WHERE cost_status = 'unpriced') AS unpriced_requests,
           COUNT(*) FILTER (WHERE usage_estimated)          AS estimated_requests
         FROM tokens_usage
         WHERE ${timeFilter}
         GROUP BY model, provider
         ORDER BY estimated_cost_usd DESC`
      );

      return res.rows.map(r => ({
        model: r.model,
        provider: r.provider,
        total_tokens: parseInt(r.total_tokens),
        prompt_tokens: parseInt(r.prompt_tokens),
        completion_tokens: parseInt(r.completion_tokens),
        total_requests: parseInt(r.total_requests),
        estimated_cost_usd: parseFloat(r.estimated_cost_usd),
        unpriced_requests: parseInt(r.unpriced_requests),
        estimated_requests: parseInt(r.estimated_requests),
      }));
    } catch (err) {
      console.error('Exception while getting token stats by model:', err);
      return [];
    }
  }

  async getTokenStatsByUser(hours: number = 24, useCurrentMonth: boolean = false): Promise<Array<{
    user_id: string;
    total_tokens: number;
    total_requests: number;
    estimated_cost_usd: number;
  }>> {
    try {
      let timeFilter = `tu.timestamp >= NOW() - INTERVAL '${hours} hours'`;
      if (useCurrentMonth) timeFilter = "tu.timestamp >= date_trunc('month', NOW())";

      const res = await pool.query(
        `SELECT
           COALESCE(u.name, u.email, tu.user_id::text, 'unknown') AS user_id,
           COALESCE(SUM(tu.total_tokens), 0)       AS total_tokens,
           COUNT(*)                                AS total_requests,
           COALESCE(SUM(tu.estimated_cost_usd), 0) AS estimated_cost_usd
         FROM tokens_usage tu
         LEFT JOIN users u ON u.id = tu.user_id::uuid
         WHERE ${timeFilter} AND tu.user_id IS NOT NULL
         GROUP BY u.name, u.email, tu.user_id
         ORDER BY estimated_cost_usd DESC`
      );

      return res.rows.map(r => ({
        user_id: r.user_id,
        total_tokens: parseInt(r.total_tokens),
        total_requests: parseInt(r.total_requests),
        estimated_cost_usd: parseFloat(r.estimated_cost_usd),
      }));
    } catch (err) {
      console.error('Exception while getting token stats by user:', err);
      return [];
    }
  }

  /**
   * Spend grouped by what the calls were for, or by the domain they served.
   * Rows written before per-call attribution existed group under '(none)'.
   */
  async getTokenStatsBreakdown(
    dimension: 'purpose' | 'domain',
    hours: number = 24,
    useCurrentMonth: boolean = false,
  ): Promise<Array<{
    key: string;
    total_tokens: number;
    total_requests: number;
    estimated_cost_usd: number;
  }>> {
    const column = dimension === 'purpose' ? 'purpose' : 'domain_slug';
    try {
      const timeFilter = useCurrentMonth
        ? "timestamp >= date_trunc('month', NOW())"
        : 'timestamp >= NOW() - make_interval(hours => $1)';
      const res = await pool.query(
        `SELECT
           COALESCE(${column}, '(none)')        AS key,
           COALESCE(SUM(total_tokens), 0)       AS total_tokens,
           COUNT(*)                             AS total_requests,
           COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
         FROM tokens_usage
         WHERE ${timeFilter}
         GROUP BY 1
         ORDER BY estimated_cost_usd DESC, total_requests DESC`,
        useCurrentMonth ? [] : [hours],
      );
      return res.rows.map(r => ({
        key: r.key,
        total_tokens: parseInt(r.total_tokens),
        total_requests: parseInt(r.total_requests),
        estimated_cost_usd: parseFloat(r.estimated_cost_usd),
      }));
    } catch (err) {
      console.error('Exception while getting token stats by %s:', dimension, err);
      return [];
    }
  }

  /**
   * The price each cloud model is charged at: the admin's manual price when
   * one was saved, else the bundled catalog's. Lists the model_pricing rows
   * plus every cloud model used this month.
   */
  async getModelPricing(): Promise<Array<{
    model_id: string;
    provider: string;
    display_name: string;
    input_price_per_1m: number;
    output_price_per_1m: number;
    source: PriceSource;
    catalog_input_per_1m: number | null;
    catalog_output_per_1m: number | null;
    long_prompt_input_per_1m: number | null;
    long_prompt_output_per_1m: number | null;
  }>> {
    try {
      const [stored, used] = await Promise.all([
        pool.query(
          `SELECT model_id, provider, display_name, input_price_per_1m, output_price_per_1m, manual_override
           FROM model_pricing`,
        ),
        pool.query(
          `SELECT DISTINCT model, provider FROM tokens_usage
           WHERE timestamp >= date_trunc('month', NOW())`,
        ),
      ]);
      const rows = new Map<string, { provider: string; display_name: string; manual: { input: number; output: number } | null }>();
      for (const r of stored.rows) {
        rows.set(r.model_id, {
          provider: r.provider,
          display_name: r.display_name,
          manual: r.manual_override
            ? { input: parseFloat(r.input_price_per_1m), output: parseFloat(r.output_price_per_1m) }
            : null,
        });
      }
      for (const r of used.rows) {
        if (!rows.has(r.model)) rows.set(r.model, { provider: r.provider, display_name: r.model, manual: null });
      }

      return [...rows.entries()]
        .filter(([, row]) => !isFreeProvider(row.provider))
        .map(([modelId, row]) => {
          const catalog = catalogRates(row.provider, modelId);
          const source: PriceSource = row.manual ? 'manual' : catalog ? 'catalog' : 'none';
          return {
            model_id: modelId,
            provider: row.provider,
            display_name: row.display_name,
            input_price_per_1m: row.manual?.input ?? catalog?.inputPer1m ?? 0,
            output_price_per_1m: row.manual?.output ?? catalog?.outputPer1m ?? 0,
            source,
            catalog_input_per_1m: catalog?.inputPer1m ?? null,
            catalog_output_per_1m: catalog?.outputPer1m ?? null,
            long_prompt_input_per_1m: catalog?.longPrompt?.inputPer1m ?? null,
            long_prompt_output_per_1m: catalog?.longPrompt?.outputPer1m ?? null,
          };
        })
        .sort((a, b) => a.provider.localeCompare(b.provider) || a.display_name.localeCompare(b.display_name));
    } catch (err) {
      console.error('Exception while getting model pricing:', err);
      return [];
    }
  }

  /** Saves an admin's price for a model; it overrides the catalog from now on. */
  async saveModelPricing(modelId: string, inputPer1m: number, outputPer1m: number, provider: string): Promise<void> {
    await pool.query(
      `INSERT INTO model_pricing (model_id, provider, display_name, input_price_per_1m, output_price_per_1m, manual_override)
       VALUES ($3, $4, $3, $1, $2, TRUE)
       ON CONFLICT (model_id) DO UPDATE SET
         input_price_per_1m = EXCLUDED.input_price_per_1m,
         output_price_per_1m = EXCLUDED.output_price_per_1m,
         manual_override = TRUE,
         updated_at = NOW()`,
      [inputPer1m, outputPer1m, modelId, provider]
    );
  }

  /** Drops an admin's price: the model goes back to the catalog price. */
  async resetModelPricing(modelId: string): Promise<void> {
    await pool.query(
      `UPDATE model_pricing SET manual_override = FALSE, updated_at = NOW() WHERE model_id = $1`,
      [modelId]
    );
  }

  /**
   * Get Tavily API call statistics for a time range
   */
  async getTavilyStats(hours: number = 24, useCurrentMonth: boolean = false): Promise<{
    total_calls: number;
    successful_calls: number;
    failed_calls: number;
    avg_response_time_ms: number;
    cache_hit_rate?: number;
  }> {
    try {
      // For simplicity, just querying the view or raw table aggregation
      // We will execute raw aggregation here for flexibility

      let timeFilter = `timestamp >= NOW() - INTERVAL '${hours} hours'`;
      if (useCurrentMonth) {
        timeFilter = "timestamp >= date_trunc('month', NOW())";
      }

      const res = await pool.query(
        `SELECT
          COUNT(*) as total_calls,
          COUNT(*) FILTER (WHERE success = true) as successful_calls,
          COUNT(*) FILTER (WHERE success = false) as failed_calls,
          COALESCE(AVG(response_time_ms), 0) as avg_response_time_ms
         FROM api_logs
         WHERE api_name = 'tavily' AND ${timeFilter}`
      );

      const row = res.rows[0];
      return {
        total_calls: parseInt(row.total_calls),
        successful_calls: parseInt(row.successful_calls),
        failed_calls: parseInt(row.failed_calls),
        avg_response_time_ms: parseFloat(row.avg_response_time_ms)
      };
    } catch (err) {
      console.error('Exception while getting Tavily stats:', err);
      return {
        total_calls: 0,
        successful_calls: 0,
        failed_calls: 0,
        avg_response_time_ms: 0,
      };
    }
  }

  /**
   * Get token usage statistics for a time range
   */
  async getTokenStats(hours: number = 24, useCurrentMonth: boolean = false): Promise<{
    total_tokens: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_requests: number;
    estimated_cost_usd: number;
  }> {
    try {
      let timeFilter = `timestamp >= NOW() - INTERVAL '${hours} hours'`;
      if (useCurrentMonth) {
        timeFilter = "timestamp >= date_trunc('month', NOW())";
      }

      const res = await pool.query(
        `SELECT
           COALESCE(SUM(total_tokens), 0) as total_tokens,
           COALESCE(SUM(prompt_tokens), 0) as prompt_tokens,
           COALESCE(SUM(completion_tokens), 0) as completion_tokens,
           COUNT(*) as total_requests,
           COALESCE(SUM(estimated_cost_usd), 0) as estimated_cost_usd
         FROM tokens_usage
         WHERE ${timeFilter}`
      );

      const row = res.rows[0];

      return {
        total_tokens: parseInt(row.total_tokens),
        prompt_tokens: parseInt(row.prompt_tokens),
        completion_tokens: parseInt(row.completion_tokens),
        total_requests: parseInt(row.total_requests),
        estimated_cost_usd: parseFloat(row.estimated_cost_usd),
      };
    } catch (err) {
      console.error('Exception while getting token stats:', err);
      return {
        total_tokens: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_requests: 0,
        estimated_cost_usd: 0,
      };
    }
  }
}
