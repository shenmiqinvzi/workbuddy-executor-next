import { WbxError } from '../util.mjs';

export function canEnforceHardCostCap(capability) {
  if (!capability || typeof capability !== 'object') return false;
  return capability.hardCostCap === true || capability.capabilities?.hardCostCap === true;
}

/**
 * A provider's price table and token counts are both required. Missing or
 * unknown inputs stay null; they are never replaced with zero.
 */
export function calculateKnownModelCost({ pricing, inputTokens, outputTokens } = {}) {
  const unknown = (reason) => ({
    known: false,
    amount: null,
    currency: null,
    unit: 'currency',
    reason
  });
  if (!pricing || pricing.known !== true) return unknown('Model pricing is not known.');
  if (!Number.isFinite(pricing.inputPerMillion) || pricing.inputPerMillion < 0
    || !Number.isFinite(pricing.outputPerMillion) || pricing.outputPerMillion < 0) {
    return unknown('Input and output token prices are required.');
  }
  const currency = typeof pricing.currency === 'string' ? pricing.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) return unknown('Pricing currency is unknown.');
  if (!Number.isFinite(inputTokens) || inputTokens < 0 || !Number.isFinite(outputTokens) || outputTokens < 0) {
    return unknown('Known input and output token counts are required.');
  }
  const amount = (inputTokens * pricing.inputPerMillion + outputTokens * pricing.outputPerMillion) / 1_000_000;
  return {
    known: true,
    amount,
    currency,
    unit: 'currency',
    reason: null,
    formula: 'inputTokens * inputPerMillion / 1e6 + outputTokens * outputPerMillion / 1e6'
  };
}

export function hardCostCapDecision(capability, { maxAmount = null, currency = null } = {}) {
  const enforceable = canEnforceHardCostCap(capability);
  if (enforceable) {
    return {
      enforceable: true,
      supported: true,
      providerCapability: true,
      maxAmount: Number.isFinite(maxAmount) ? maxAmount : null,
      currency: typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : null,
      reason: null
    };
  }
  return {
    enforceable: false,
    supported: false,
    providerCapability: false,
    maxAmount: Number.isFinite(maxAmount) ? maxAmount : null,
    currency: typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : null,
    reason: 'The source did not explicitly advertise enforceable hard cost caps; estimates and remaining balances are not a hard cap.'
  };
}

export function requireHardCostCap(capability, { maxAmount = null, currency = null, sourceKey = null } = {}) {
  const decision = hardCostCapDecision(capability, { maxAmount, currency });
  if (!decision.enforceable) {
    throw new WbxError('HARD_COST_CAP_UNSUPPORTED', decision.reason, {
      status: 400,
      details: { sourceKey, ...decision }
    });
  }
  return decision;
}
