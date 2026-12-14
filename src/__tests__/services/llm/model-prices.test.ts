// Every paid model the app offers needs a price: without one its calls are
// recorded at $0 and the domain spend caps never see them.
//
// When this fails after adding a model, update the price catalog:
//   npm install @pydantic/genai-prices@latest --save-exact
// If the catalog does not know the model yet, add it to KNOWN_UNPRICED with the
// reason, and set its price by hand in Logs → Metrics → Model Pricing on each Unit.

const query = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: (...args: unknown[]) => query(...args) } }));

import { MODELS } from '@/app/services/llm/models';
import { catalogRates, isFreeProvider } from '@/app/services/llm/pricing';

/** Paid models used outside the model picker. */
const OTHER_PAID_MODELS = [
  // Default OPENAI_EMBEDDING_MODEL (services/rag/embedding.service.ts).
  { provider: 'openai', id: 'text-embedding-3-small' },
];

/** `provider/model` → why it has no catalog price yet. */
const KNOWN_UNPRICED: Record<string, string> = {};

const paidModels = [
  ...MODELS.map(model => ({ provider: model.provider as string, id: model.id })),
  ...OTHER_PAID_MODELS,
].filter(model => !isFreeProvider(model.provider));

describe('model prices', () => {
  test('every paid model the app offers has a catalog price', () => {
    const missing = paidModels
      .map(model => `${model.provider}/${model.id}`)
      .filter(key => !KNOWN_UNPRICED[key])
      .filter(key => {
        const [provider, ...rest] = key.split('/');
        return !catalogRates(provider, rest.join('/'));
      });
    expect(missing).toEqual([]);
  });

  test('KNOWN_UNPRICED lists only models the catalog still lacks', () => {
    const nowPriced = Object.keys(KNOWN_UNPRICED).filter(key => {
      const [provider, ...rest] = key.split('/');
      return catalogRates(provider, rest.join('/')) !== null;
    });
    expect(nowPriced).toEqual([]);
  });
});
