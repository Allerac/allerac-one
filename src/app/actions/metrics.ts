'use server';

import { MetricsService, ApiLogEntry, TokenUsageEntry } from '@/app/services/infrastructure/metrics.service';
import { requireCurrentAdmin, requireCurrentUser } from '@/app/lib/auth-session';
import { invalidatePricingCache } from '@/app/services/llm/pricing';

const metricsService = new MetricsService();

export async function logApiCall(entry: ApiLogEntry) {
    try {
        const user = await requireCurrentUser();
        await metricsService.logApiCall({ ...entry, user_id: user.id });
    } catch (err) {
        console.error('Action logApiCall failed', err);
    }
}

export async function logTokenUsage(entry: TokenUsageEntry) {
    try {
        const user = await requireCurrentUser();
        await metricsService.logTokenUsage({ ...entry, user_id: user.id });
    } catch (err) {
        console.error('Action logTokenUsage failed', err);
    }
}

export async function getTavilyStats(hours: number = 24, useCurrentMonth: boolean = false) {
    await requireCurrentAdmin();
    return await metricsService.getTavilyStats(normalizeHours(hours), Boolean(useCurrentMonth));
}

export async function getTokenStats(hours: number = 24, useCurrentMonth: boolean = false) {
    await requireCurrentAdmin();
    return await metricsService.getTokenStats(normalizeHours(hours), Boolean(useCurrentMonth));
}

export async function getTokenStatsByModel(hours: number = 24, useCurrentMonth: boolean = false) {
    await requireCurrentAdmin();
    return await metricsService.getTokenStatsByModel(normalizeHours(hours), Boolean(useCurrentMonth));
}

export async function getTokenStatsByUser(hours: number = 24, useCurrentMonth: boolean = false) {
    await requireCurrentAdmin();
    return await metricsService.getTokenStatsByUser(normalizeHours(hours), Boolean(useCurrentMonth));
}

export async function getTokenStatsByPurpose(hours: number = 24, useCurrentMonth: boolean = false) {
    await requireCurrentAdmin();
    return await metricsService.getTokenStatsBreakdown('purpose', normalizeHours(hours), Boolean(useCurrentMonth));
}

export async function getTokenStatsByDomain(hours: number = 24, useCurrentMonth: boolean = false) {
    await requireCurrentAdmin();
    return await metricsService.getTokenStatsBreakdown('domain', normalizeHours(hours), Boolean(useCurrentMonth));
}

export async function getModelPricing() {
    await requireCurrentAdmin();
    return await metricsService.getModelPricing();
}

const MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/;
const PRICED_PROVIDERS = new Set(['anthropic', 'openai', 'gemini']);

export async function saveModelPricing(modelId: string, inputPer1m: number, outputPer1m: number, provider: string) {
    try {
        await requireCurrentAdmin();
        if (
            typeof modelId !== 'string'
            || !MODEL_ID_PATTERN.test(modelId)
            || !PRICED_PROVIDERS.has(provider)
            || !Number.isFinite(inputPer1m)
            || !Number.isFinite(outputPer1m)
            || inputPer1m < 0
            || outputPer1m < 0
            || inputPer1m > 1_000_000
            || outputPer1m > 1_000_000
        ) {
            return { success: false };
        }
        await metricsService.saveModelPricing(modelId, inputPer1m, outputPer1m, provider);
        // Applies to the next call in this process; other containers pick it up within a minute.
        invalidatePricingCache();
        return { success: true };
    } catch (err) {
        console.error('Action saveModelPricing failed', err);
        return { success: false };
    }
}

export async function resetModelPricing(modelId: string) {
    try {
        await requireCurrentAdmin();
        if (typeof modelId !== 'string' || !MODEL_ID_PATTERN.test(modelId)) return { success: false };
        await metricsService.resetModelPricing(modelId);
        invalidatePricingCache();
        return { success: true };
    } catch (err) {
        console.error('Action resetModelPricing failed', err);
        return { success: false };
    }
}

function normalizeHours(hours: number): number {
    return Number.isFinite(hours) ? Math.min(Math.max(Math.trunc(hours), 1), 24 * 366) : 24;
}
