import { WbxError, canonicalJson, isPlainObject, parseJson, sha256, toIso } from '../util.mjs';
import { effectivePolicy } from '../config.mjs';
import { ensureResourceSchema } from './schema.mjs';
import { calculateKnownModelCost } from './pricing.mjs';
import { safeId, sanitizeCode, sanitizeText } from './sanitize.mjs';

const INPUT_ALIASES = Object.freeze(['inputTokens', 'input_tokens', 'prompt_tokens', 'promptTokens']);
const OUTPUT_ALIASES = Object.freeze(['outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens']);
const CACHE_READ_ALIASES = Object.freeze([
  'cacheReadTokens', 'cache_read_tokens', 'cache_read_input_tokens', 'cached_input_tokens', 'cachedTokens', 'cached_tokens'
]);
const COST_ALIASES = Object.freeze(['costAmount', 'cost_amount', 'totalCost', 'total_cost']);
const CURRENCY_ALIASES = Object.freeze(['currency', 'costCurrency', 'cost_currency']);
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

function own(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function hasAny(object, keys) {
  return keys.some((key) => own(object, key));
}

function invalid(message, details = undefined) {
  return new WbxError('USAGE_INVALID', message, { status: 400, ...(details === undefined ? {} : { details }) });
}

function readNumberField(object, aliases, field, { integer = true } = {}) {
  let value = null;
  let source = null;
  for (const alias of aliases) {
    if (!own(object, alias) || object[alias] === null || object[alias] === undefined) continue;
    const candidate = object[alias];
    if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < 0 || (integer && !Number.isInteger(candidate))) {
      throw invalid(`${field} must be a non-negative ${integer ? 'integer' : 'finite number'}; received ${alias}`, { field, value: candidate });
    }
    if (value !== null && candidate !== value) {
      throw invalid(`Conflicting values were supplied for ${field}`, { field, values: { [source]: value, [alias]: candidate } });
    }
    value = candidate;
    source = alias;
  }
  return { value, source };
}

function readCurrency(value, field = 'currency') {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid(`${field} must be a three-letter currency code`, { field, value });
  const currency = value.trim().toUpperCase();
  if (!currency) return null;
  if (!CURRENCY_PATTERN.test(currency)) throw invalid(`${field} must be a three-letter currency code`, { field, value });
  return currency;
}

function mergeCurrencies(values) {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (present.length === 0) return null;
  const unique = [...new Set(present)];
  if (unique.length > 1) {
    throw new WbxError('USAGE_CURRENCY_MISMATCH', `Conflicting cost currencies were supplied: ${unique.join(', ')}`, {
      status: 400,
      details: { currencies: unique }
    });
  }
  return unique[0];
}

function pricingView(pricing) {
  if (!isPlainObject(pricing) || pricing.known !== true) {
    return { known: false, inputPerMillion: null, outputPerMillion: null, currency: null, source: 'configured_model_price' };
  }
  return {
    known: true,
    inputPerMillion: Number.isFinite(pricing.inputPerMillion) ? pricing.inputPerMillion : null,
    outputPerMillion: Number.isFinite(pricing.outputPerMillion) ? pricing.outputPerMillion : null,
    currency: typeof pricing.currency === 'string' ? pricing.currency.trim().toUpperCase() : null,
    source: 'configured_model_price'
  };
}

/**
 * Normalize executor usage without inventing token counts. Missing fields stay
 * null. Invalid values (negatives, fractions, conflicting aliases, bad
 * currencies) fail closed with a typed error.
 */
export function normalizeUsageInput(rawUsage, { pricing = null, fallbackCost = null, fallbackCurrency = null } = {}) {
  if (rawUsage !== null && rawUsage !== undefined && !isPlainObject(rawUsage)) {
    throw invalid('usage must be an object or null');
  }
  const usage = isPlainObject(rawUsage) ? rawUsage : {};
  const input = readNumberField(usage, INPUT_ALIASES, 'inputTokens');
  const output = readNumberField(usage, OUTPUT_ALIASES, 'outputTokens');
  const cacheRead = readNumberField(usage, CACHE_READ_ALIASES, 'cacheReadTokens');

  let costObject = null;
  let embeddedCost = null;
  if (own(usage, 'cost') && usage.cost !== null && usage.cost !== undefined) {
    if (typeof usage.cost === 'number') {
      embeddedCost = { amount: usage.cost, currency: null };
    } else if (isPlainObject(usage.cost)) {
      costObject = usage.cost;
      embeddedCost = {
        amount: readNumberField(usage.cost, ['amount', 'value', ...COST_ALIASES], 'reported cost', { integer: false }).value,
        currency: readCurrency(usage.cost.currency ?? usage.cost.costCurrency ?? usage.cost.cost_currency ?? null, 'usage.cost.currency')
      };
    } else {
      throw invalid('usage.cost must be a number, an object, or null');
    }
  }

  const topCost = readNumberField(usage, COST_ALIASES, 'reported cost', { integer: false });
  const fallback = typeof fallbackCost === 'number' ? fallbackCost : null;
  if (fallbackCost !== null && fallbackCost !== undefined && (typeof fallbackCost !== 'number' || !Number.isFinite(fallbackCost) || fallbackCost < 0)) {
    throw invalid('reported cost must be a non-negative finite number');
  }
  const suppliedCosts = [embeddedCost?.amount ?? null, topCost.value, fallback].filter((value) => value !== null);
  if (suppliedCosts.length > 1 && suppliedCosts.some((value) => value !== suppliedCosts[0])) {
    throw invalid('Conflicting reported cost values were supplied');
  }
  const reportedCostAmount = suppliedCosts.length > 0 ? suppliedCosts[0] : null;

  const usageCurrency = costObject
    ? readCurrency(costObject.currency ?? costObject.costCurrency ?? costObject.cost_currency ?? null, 'usage.cost.currency')
    : null;
  const topCurrency = readCurrency(usage.currency ?? usage.costCurrency ?? usage.cost_currency ?? null, 'usage.currency');
  const fallbackCurrencyCode = fallbackCurrency === null || fallbackCurrency === undefined ? null : readCurrency(fallbackCurrency, 'result.costCurrency');
  const reportedCostCurrency = mergeCurrencies([usageCurrency, topCurrency, fallbackCurrencyCode]);
  let reportedCostReason = null;
  if (reportedCostAmount !== null && reportedCostCurrency === null) {
    reportedCostReason = 'A reported cost without a three-letter currency code is kept unverified.';
  }

  const normalizedPricing = pricingView(pricing);
  if (reportedCostCurrency !== null && normalizedPricing.known && normalizedPricing.currency !== reportedCostCurrency) {
    throw new WbxError('USAGE_CURRENCY_MISMATCH', `Reported cost currency ${reportedCostCurrency} does not match configured pricing currency ${normalizedPricing.currency}`, {
      status: 400,
      details: { reportedCostCurrency, pricingCurrency: normalizedPricing.currency }
    });
  }

  const explicitUnknown = rawUsage === null || rawUsage === undefined || usage.known === false;
  const inputTokens = explicitUnknown ? null : input.value;
  const outputTokens = explicitUnknown ? null : output.value;
  const cacheReadTokens = explicitUnknown ? null : cacheRead.value;
  const tokenValues = [inputTokens, outputTokens].filter((value) => value !== null);
  let tokenStatus = 'unknown';
  if (!explicitUnknown && inputTokens !== null && outputTokens !== null) tokenStatus = 'known';
  else if (tokenValues.length > 0) tokenStatus = 'partial';
  let tokenReason = null;
  if (rawUsage === null || rawUsage === undefined) tokenReason = 'Executor result omitted usage.';
  else if (usage.known === false) tokenReason = 'Executor marked usage as unknown.';
  else if (tokenStatus === 'partial') tokenReason = 'Input and output token counts are incompletely reported.';
  else if (tokenStatus === 'unknown') tokenReason = 'Input and output token counts are missing.';

  let cost = { known: false, amount: null, currency: null, unit: 'currency', reason: 'Model pricing is not known.' };
  if (normalizedPricing.known) {
    if (inputTokens !== null && outputTokens !== null) {
      cost = calculateKnownModelCost({
        pricing: {
          known: true,
          inputPerMillion: normalizedPricing.inputPerMillion,
          outputPerMillion: normalizedPricing.outputPerMillion,
          currency: normalizedPricing.currency
        },
        inputTokens,
        outputTokens
      });
    } else {
      cost = {
        known: false,
        amount: null,
        currency: null,
        unit: 'currency',
        reason: 'Known input and output token counts are required.'
      };
    }
  }

  return {
    tokens: {
      status: tokenStatus,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      unit: 'tokens',
      reason: tokenReason
    },
    cost: {
      status: cost.known ? 'known' : 'unknown',
      known: cost.known,
      amount: cost.known ? cost.amount : null,
      currency: cost.known ? cost.currency : null,
      unit: 'currency',
      reason: cost.reason ?? null,
      basis: 'configured_model_price_calculation',
      providerConfirmed: false,
      exact: false
    },
    reportedCost: {
      status: reportedCostAmount === null || reportedCostCurrency === null ? 'unknown' : 'reported',
      amount: reportedCostAmount,
      currency: reportedCostCurrency,
      reason: reportedCostReason,
      providerConfirmed: false,
      note: 'Executor-reported cost. Not verified against a provider invoice or payment receipt.'
    },
    pricing: normalizedPricing,
    tokenStatus,
    tokenReason,
    costStatus: cost.known ? 'known' : 'unknown',
    costAmount: cost.known ? cost.amount : null,
    costCurrency: cost.known ? cost.currency : null,
    costReason: cost.reason ?? null,
    reportedCostAmount: reportedCostCurrency === null ? null : reportedCostAmount,
    reportedCostCurrency,
    rawUsage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      reportedCost: reportedCostAmount,
      reportedCostCurrency,
      explicitUnknown
    }
  };
}

function numericTotal(records, field) {
  const values = records.map((record) => record[field]).filter((value) => value !== null && value !== undefined);
  const knownRecords = values.length;
  if (knownRecords === 0) return { status: 'unknown', total: null, knownTotal: null, knownRecords, totalRecords: records.length };
  const sum = values.reduce((accumulator, value) => accumulator + value, 0);
  const status = knownRecords === records.length ? 'known' : 'partial';
  return { status, total: status === 'known' ? sum : null, knownTotal: sum, knownRecords, totalRecords: records.length };
}

function summarizeCurrencyAmounts(records, { knownOnly }) {
  const totalsByCurrency = {};
  let knownOrReported = 0;
  let unknown = 0;
  for (const record of records) {
    const amount = knownOnly ? record.costAmount : record.reportedCostAmount;
    const currency = knownOnly ? record.costCurrency : record.reportedCostCurrency;
    const status = knownOnly ? record.costStatus : (amount === null ? 'unknown' : 'reported');
    if (status === 'known' || status === 'reported') {
      if (amount === null || currency === null) {
        unknown += 1;
        continue;
      }
      knownOrReported += 1;
      const entry = totalsByCurrency[currency] ?? { currency, amount: 0, records: 0 };
      entry.amount += amount;
      entry.records += 1;
      totalsByCurrency[currency] = entry;
    } else {
      unknown += 1;
    }
  }
  const currencies = Object.keys(totalsByCurrency).sort();
  let status = 'unknown';
  if (knownOrReported > 0) {
    if (knownOrReported !== records.length) status = 'partial';
    else if (currencies.length > 1) status = 'multiple_currencies';
    else status = knownOnly ? 'known' : 'reported';
  }
  const single = status === 'known' || status === 'reported' ? totalsByCurrency[currencies[0]] : null;
  return {
    status,
    amount: single ? single.amount : null,
    currency: single ? single.currency : null,
    totalsByCurrency,
    currencies,
    knownRecords: knownOrReported,
    unknownRecords: unknown,
    totalRecords: records.length,
    providerConfirmed: false,
    exact: false,
    basis: knownOnly ? 'configured_model_price_calculation' : 'executor_reported',
    note: knownOnly
      ? 'Computed from configured model prices. Not a provider invoice, payment receipt, or guarantee of actual charge.'
      : 'Executor-reported cost. Not verified against a provider invoice or payment receipt.'
  };
}

export function summarizeUsageRecords(records = []) {
  const input = numericTotal(records, 'inputTokens');
  const output = numericTotal(records, 'outputTokens');
  const cacheRead = numericTotal(records, 'cacheReadTokens');
  const tokenStatuses = [input.status, output.status];
  let tokenStatus = 'unknown';
  if (tokenStatuses.every((status) => status === 'known')) tokenStatus = 'known';
  else if (tokenStatuses.some((status) => status !== 'unknown')) tokenStatus = 'partial';
  const tokens = {
    status: tokenStatus,
    inputTokens: input.total,
    outputTokens: output.total,
    cacheReadTokens: cacheRead.total,
    knownInputTokens: input.knownTotal,
    knownOutputTokens: output.knownTotal,
    knownCacheReadTokens: cacheRead.knownTotal,
    inputStatus: input.status,
    outputStatus: output.status,
    cacheReadStatus: cacheRead.status,
    inputKnownRecords: input.knownRecords,
    outputKnownRecords: output.knownRecords,
    cacheReadKnownRecords: cacheRead.knownRecords,
    totalRecords: records.length,
    unit: 'tokens'
  };
  const cost = summarizeCurrencyAmounts(records, { knownOnly: true });
  const reportedCosts = summarizeCurrencyAmounts(records, { knownOnly: false });
  return { tokens, cost, reportedCosts };
}

function groupRecords(records, keyFor, fieldsFor) {
  const groups = new Map();
  for (const record of records) {
    const key = keyFor(record);
    if (!groups.has(key)) groups.set(key, { ...fieldsFor(record), records: [] });
    groups.get(key).records.push(record);
  }
  return [...groups.values()].map((group) => {
    const { records: groupRecords, ...metadata } = group;
    return { ...metadata, recordsCount: groupRecords.length, ...summarizeUsageRecords(groupRecords) };
  }).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
}

function modelKey(record) {
  return [record.executorId, record.connectionId ?? '', record.providerId ?? '', record.modelId, record.reasoningEffort ?? ''].join('\u0000');
}

function modelFields(record) {
  return {
    executorId: record.executorId,
    connectionId: record.connectionId,
    providerId: record.providerId,
    modelId: record.modelId,
    reasoningEffort: record.reasoningEffort
  };
}

function taskFields(record) {
  return { taskId: record.taskId };
}

function rowToRecord(row) {
  const tokens = {
    status: row.token_status,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    unit: row.unit ?? 'tokens',
    reason: row.token_reason
  };
  const pricing = {
    known: Boolean(row.pricing_known),
    inputPerMillion: row.input_price_per_million,
    outputPerMillion: row.output_price_per_million,
    currency: row.pricing_currency,
    source: 'configured_model_price'
  };
  const cost = {
    status: row.cost_status,
    known: row.cost_status === 'known',
    amount: row.cost_amount,
    currency: row.cost_currency,
    unit: 'currency',
    reason: row.cost_reason,
    basis: 'configured_model_price_calculation',
    providerConfirmed: false,
    exact: false
  };
  return {
    idempotencyKey: row.idempotency_key,
    requestDigest: row.request_digest,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    executorId: row.executor_id,
    connectionId: row.connection_id,
    providerId: row.provider_id,
    modelId: row.model_id,
    reasoningEffort: row.reasoning_effort,
    resultStatus: row.result_status,
    attemptState: row.attempt_state,
    observedAt: row.observed_at,
    recordedAt: row.recorded_at,
    unit: row.unit ?? 'tokens',
    tokens,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    tokenStatus: row.token_status,
    tokenReason: row.token_reason,
    pricing,
    cost,
    costStatus: row.cost_status,
    costAmount: row.cost_amount,
    costCurrency: row.cost_currency,
    costReason: row.cost_reason,
    reportedCost: {
      status: row.reported_cost_amount === null ? 'unknown' : 'reported',
      amount: row.reported_cost_amount,
      currency: row.reported_cost_currency,
      providerConfirmed: false,
      note: 'Executor-reported cost. Not verified against a provider invoice or payment receipt.'
    },
    reportedCostAmount: row.reported_cost_amount,
    reportedCostCurrency: row.reported_cost_currency,
    rawUsage: parseJson(row.raw_usage_json, null),
    providerConfirmed: false,
    exact: false
  };
}

function validityOfUsageLine(line, index, topCurrency) {
  const errors = [];
  const path = `lines[${index}]`;
  if (!isPlainObject(line)) {
    errors.push({ path, code: 'LINE_NOT_OBJECT', message: 'Bill line must be an object.' });
    return { errors, normalized: null };
  }
  if (!line.key && !line.taskId) {
    errors.push({ path, code: 'LINE_IDENTIFIER_REQUIRED', message: 'A bill line requires key or taskId for local matching.' });
  }
  const normalized = {
    key: typeof line.key === 'string' && line.key.trim() ? line.key.trim() : null,
    taskId: typeof line.taskId === 'string' && line.taskId.trim() ? line.taskId.trim() : null,
    attemptId: typeof line.attemptId === 'string' && line.attemptId.trim() ? line.attemptId.trim() : null,
    executorId: typeof line.executorId === 'string' && line.executorId.trim() ? line.executorId.trim() : null,
    modelId: typeof line.modelId === 'string' && line.modelId.trim() ? line.modelId.trim() : null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cost: null,
    currency: topCurrency
  };
  for (const [field, aliases] of [
    ['inputTokens', ['inputTokens', 'input_tokens']],
    ['outputTokens', ['outputTokens', 'output_tokens']],
    ['cacheReadTokens', ['cacheReadTokens', 'cache_read_tokens']]
  ]) {
    try {
      const found = readNumberField(line, aliases, field);
      normalized[field] = found.value;
    } catch (error) {
      errors.push({ path: `${path}.${field}`, code: error.code ?? 'USAGE_INVALID', message: error.message });
    }
  }
  try {
    const foundCost = readNumberField(line, ['cost', 'costAmount', 'amount'], 'cost', { integer: false });
    normalized.cost = foundCost.value;
  } catch (error) {
    errors.push({ path: `${path}.cost`, code: error.code ?? 'USAGE_INVALID', message: error.message });
  }
  try {
    normalized.currency = mergeCurrencies([topCurrency, readCurrency(line.currency, `${path}.currency`)]);
  } catch (error) {
    errors.push({ path: `${path}.currency`, code: error.code ?? 'USAGE_INVALID', message: error.message });
  }
  if (normalized.cost !== null && normalized.currency === null) {
    errors.push({ path: `${path}.currency`, code: 'CURRENCY_REQUIRED', message: 'A bill cost requires a currency.' });
  }
  return { errors, normalized };
}

/**
 * Validate a caller-supplied reconciliation format. Passing validation never
 * means a real provider invoice, purchase order, or payment was verified.
 */
export function validateBillingReconciliationInput(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return {
      schemaVersion: 1,
      valid: false,
      errors: [{ path: '', code: 'BILL_INPUT_NOT_OBJECT', message: 'Billing reconciliation input must be an object.' }],
      normalized: null,
      providerVerified: false,
      note: 'Caller-supplied bill records. No provider invoice or payment was verified.'
    };
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== 1) {
    errors.push({ path: 'schemaVersion', code: 'UNSUPPORTED_BILL_SCHEMA', message: 'Only billing reconciliation schemaVersion 1 is supported.' });
  }
  let topCurrency = null;
  try {
    topCurrency = readCurrency(input.currency, 'currency');
  } catch (error) {
    errors.push({ path: 'currency', code: error.code ?? 'USAGE_INVALID', message: error.message });
  }
  if (topCurrency === null) {
    errors.push({ path: 'currency', code: 'CURRENCY_REQUIRED', message: 'A three-letter bill currency is required.' });
  }
  if (!Array.isArray(input.lines)) {
    errors.push({ path: 'lines', code: 'BILL_LINES_REQUIRED', message: 'lines must be an array.' });
  }
  const normalizedLines = [];
  const keys = new Set();
  if (Array.isArray(input.lines)) {
    input.lines.forEach((line, index) => {
      const parsed = validityOfUsageLine(line, index, topCurrency);
      errors.push(...parsed.errors);
      if (parsed.errors.length > 0 || !parsed.normalized) return;
      if (parsed.normalized.key !== null) {
        if (keys.has(parsed.normalized.key)) {
          errors.push({ path: `lines[${index}].key`, code: 'DUPLICATE_BILL_KEY', message: `Duplicate bill line key: ${parsed.normalized.key}` });
          return;
        }
        keys.add(parsed.normalized.key);
      }
      normalizedLines.push(parsed.normalized);
    });
  }
  return {
    schemaVersion: 1,
    valid: errors.length === 0,
    errors,
    normalized: errors.length === 0 ? {
      schemaVersion: 1,
      source: typeof input.source === 'string' ? input.source : 'caller_supplied',
      provider: typeof input.provider === 'string' ? input.provider : null,
      currency: topCurrency,
      lines: normalizedLines
    } : null,
    providerVerified: false,
    note: 'Caller-supplied bill records. No provider invoice or payment was verified.'
  };
}

function matchesBillLine(record, line) {
  if (line.key !== null && line.key === record.idempotencyKey) return true;
  if (line.taskId !== null && line.taskId === record.taskId) {
    if (line.attemptId === null || line.attemptId === record.attemptId) return true;
  }
  return false;
}

function compareNumber(local, bill, field, result) {
  if (bill === null && local === null) return;
  if (bill === null || local === null) {
    result.unverifiable.push({ field, reason: 'one_side_missing' });
    return;
  }
  if (bill !== local) {
    result.mismatches.push({ field, local, bill });
  } else {
    result.compared.push(field);
  }
}

/**
 * Compare local attribution with caller-supplied lines. The result is scoped
 * explicitly to local-vs-input consistency, not real supplier billing.
 */
export function reconcileUsageWithBill(input, records = []) {
  const validation = validateBillingReconciliationInput(input);
  if (!validation.valid) {
    return { valid: false, errors: validation.errors, providerVerified: false, verifiedAgainstInvoice: false, note: validation.note };
  }
  const lines = validation.normalized.lines;
  const usedLines = new Set();
  const items = [];
  const counts = { matched: 0, mismatch: 0, unverifiable: 0 };
  for (const record of records) {
    const matching = [];
    lines.forEach((line, index) => {
      if (!usedLines.has(index) && matchesBillLine(record, line)) {
        usedLines.add(index);
        matching.push(line);
      }
    });
    if (matching.length === 0) {
      counts.unverifiable += 1;
      items.push({ status: 'missing_bill', taskId: record.taskId, attemptId: record.attemptId, key: record.idempotencyKey });
      continue;
    }
    const result = { mismatches: [], unverifiable: [], compared: [] };
    const sum = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cost: null };
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cost']) {
      const values = matching.map((line) => line[field]).filter((value) => value !== null);
      if (values.length === 0) sum[field] = null;
      else if (values.length !== matching.length) {
        result.unverifiable.push({ field, reason: 'partial_bill_lines' });
        sum[field] = null;
      } else {
        sum[field] = values.reduce((accumulator, value) => accumulator + value, 0);
      }
    }
    const billCurrencies = matching.map((line) => line.currency).filter((value) => value !== null);
    if (billCurrencies.length > 0 && (billCurrencies.length !== matching.length || billCurrencies.some((currency) => currency !== billCurrencies[0]))) {
      result.unverifiable.push({ field: 'currency', reason: 'bill_currency_missing_or_mixed' });
      sum.cost = null;
    }
    if (sum.cost !== null && record.cost.known && billCurrencies[0] !== record.cost.currency) {
      result.mismatches.push({ field: 'currency', local: record.cost.currency, bill: billCurrencies[0] });
    } else if (sum.cost !== null && record.cost.known) {
      compareNumber(record.cost.amount, sum.cost, 'cost', result);
    } else if (sum.cost !== null && !record.cost.known) {
      result.unverifiable.push({ field: 'cost', reason: 'local_cost_unknown' });
    }
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens']) {
      const local = record.tokens[field];
      if (sum[field] !== null && local === null) result.unverifiable.push({ field, reason: 'local_usage_unknown' });
      else compareNumber(local, sum[field], field, result);
    }
    let status = 'matched';
    if (result.mismatches.length > 0) status = 'mismatch';
    else if (result.unverifiable.length > 0 || result.compared.length === 0) status = 'unverifiable';
    counts[status] += 1;
    items.push({
      status,
      taskId: record.taskId,
      attemptId: record.attemptId,
      key: record.idempotencyKey,
      billLineCount: matching.length,
      compared: result.compared,
      mismatches: result.mismatches,
      unverifiable: result.unverifiable
    });
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (usedLines.has(index)) continue;
    counts.mismatch += 0;
    items.push({ status: 'missing_local', bill: lines[index] });
  }
  return {
    valid: true,
    providerVerified: false,
    verifiedAgainstInvoice: false,
    summary: {
      matched: counts.matched,
      mismatch: counts.mismatch,
      unverifiable: items.filter((item) => item.status === 'unverifiable').length,
      missingLocal: items.filter((item) => item.status === 'missing_local').length,
      missingBill: items.filter((item) => item.status === 'missing_bill').length
    },
    items,
    note: 'Local attribution compared only with caller-supplied lines. No real provider invoice, purchase, or charge was verified.'
  };
}

export class TaskUsageStore {
  constructor({ db, config = {}, now = () => new Date(), resources = null } = {}) {
    ensureResourceSchema(db);
    this.db = db;
    this.config = config ?? {};
    this.now = now;
    this.resources = resources;
  }

  nowIso() {
    const value = this.now();
    return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : new Date().toISOString();
  }

  _pricingFor(execution = {}, explicitPricing = undefined) {
    if (explicitPricing !== undefined) return explicitPricing;
    const executor = this.config?.executors?.[execution.executorId];
    const model = executor?.models?.find?.((item) => item.id === execution.modelId);
    return model?.pricing ?? { known: false };
  }

  _execution(input = {}) {
    const execution = isPlainObject(input.execution) ? input.execution : {};
    const pick = (key) => input[key] ?? execution[key] ?? null;
    return {
      executorId: String(pick('executorId') ?? 'unknown'),
      connectionId: pick('connectionId') === null ? null : String(pick('connectionId')),
      providerId: pick('providerId') === null ? null : String(pick('providerId')),
      modelId: String(pick('modelId') ?? 'unknown'),
      reasoningEffort: pick('reasoningEffort') === null ? null : String(pick('reasoningEffort'))
    };
  }

  recordAttemptUsage(input = {}) {
    if (!isPlainObject(input)) throw new WbxError('USAGE_INPUT_REQUIRED', 'Usage attribution input must be an object', { status: 400 });
    const taskId = typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId : null;
    const attemptId = typeof input.attemptId === 'string' && input.attemptId.trim() ? input.attemptId : null;
    if (!taskId || !attemptId) throw new WbxError('USAGE_INPUT_REQUIRED', 'taskId and attemptId are required for usage attribution', { status: 400 });
    const execution = this._execution(input);
    const pricing = this._pricingFor(execution, input.pricing);
    const normalized = normalizeUsageInput(input.usage, {
      pricing,
      fallbackCost: input.cost ?? null,
      fallbackCurrency: input.costCurrency ?? input.currency ?? null
    });
    const resultStatus = sanitizeCode(input.resultStatus ?? 'unknown', 'unknown');
    const attemptState = sanitizeCode(input.attemptState ?? input.resultStatus ?? 'unknown', 'unknown');
    const observedAt = toIso(input.observedAt) ?? this.nowIso();
    const recordedAt = this.nowIso();
    const idempotencyKey = `usage_${sha256(canonicalJson({ taskId, attemptId })).slice(0, 32)}`;
    const requestDigest = sha256(canonicalJson({
      taskId,
      attemptId,
      execution,
      pricing: normalized.pricing,
      tokens: {
        inputTokens: normalized.tokens.inputTokens,
        outputTokens: normalized.tokens.outputTokens,
        cacheReadTokens: normalized.tokens.cacheReadTokens,
        status: normalized.tokenStatus
      },
      cost: {
        status: normalized.costStatus,
        amount: normalized.costAmount,
        currency: normalized.costCurrency,
        reason: normalized.costReason
      },
      reportedCost: {
        amount: normalized.reportedCostAmount,
        currency: normalized.reportedCostCurrency
      }
    }));
    const existing = this.db.get('SELECT * FROM task_usage_attribution WHERE task_id = ? AND attempt_id = ?', taskId, attemptId)
      ?? this.db.get('SELECT * FROM task_usage_attribution WHERE idempotency_key = ?', idempotencyKey);
    if (existing) {
      return {
        recorded: false,
        duplicate: true,
        conflict: existing.request_digest !== requestDigest,
        record: rowToRecord(existing)
      };
    }
    this.db.run(
      `INSERT INTO task_usage_attribution(
         idempotency_key, request_digest, task_id, attempt_id, executor_id, connection_id, provider_id, model_id,
         reasoning_effort, result_status, attempt_state, observed_at, recorded_at, input_tokens, output_tokens,
         cache_read_tokens, token_status, token_reason, input_price_per_million, output_price_per_million,
         pricing_currency, pricing_known, cost_status, cost_amount, cost_currency, cost_reason,
         reported_cost_amount, reported_cost_currency, raw_usage_json, unit
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      idempotencyKey, requestDigest, taskId, attemptId, execution.executorId, execution.connectionId, execution.providerId, execution.modelId,
      execution.reasoningEffort, resultStatus, attemptState, observedAt, recordedAt, normalized.tokens.inputTokens, normalized.tokens.outputTokens,
      normalized.tokens.cacheReadTokens, normalized.tokenStatus, normalized.tokenReason, normalized.pricing.inputPerMillion,
      normalized.pricing.outputPerMillion, normalized.pricing.currency, normalized.pricing.known ? 1 : 0,
      normalized.costStatus, normalized.costAmount, normalized.costCurrency, normalized.costReason,
      normalized.reportedCostAmount, normalized.reportedCostCurrency, canonicalJson(normalized.rawUsage), 'tokens'
    );
    const row = this.db.get('SELECT * FROM task_usage_attribution WHERE idempotency_key = ?', idempotencyKey);
    return { recorded: true, duplicate: false, conflict: false, record: rowToRecord(row) };
  }

  getAttemptRecord(taskId, attemptId) {
    const row = this.db.get('SELECT * FROM task_usage_attribution WHERE task_id = ? AND attempt_id = ?', taskId, attemptId);
    return row ? rowToRecord(row) : null;
  }

  _recordsWhere({ taskId = null, attemptId = null, limit = 5000 } = {}) {
    const bound = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 5000, 50000));
    if (taskId && attemptId) {
      return this.db.all(
        'SELECT * FROM task_usage_attribution WHERE task_id = ? AND attempt_id = ? ORDER BY recorded_at ASC, idempotency_key ASC LIMIT ?',
        taskId, attemptId, bound
      ).map(rowToRecord);
    }
    if (taskId) {
      return this.db.all(
        'SELECT * FROM task_usage_attribution WHERE task_id = ? ORDER BY recorded_at ASC, idempotency_key ASC LIMIT ?',
        taskId, bound
      ).map(rowToRecord);
    }
    if (attemptId) {
      return this.db.all(
        'SELECT * FROM task_usage_attribution WHERE attempt_id = ? ORDER BY recorded_at ASC, idempotency_key ASC LIMIT ?',
        attemptId, bound
      ).map(rowToRecord);
    }
    return this.db.all(
      'SELECT * FROM task_usage_attribution ORDER BY recorded_at ASC, idempotency_key ASC LIMIT ?',
      bound
    ).map(rowToRecord);
  }

  listRecords(options = {}) {
    const { includeRecords = true, ...filters } = options;
    const records = this._recordsWhere(filters);
    const summary = summarizeUsageRecords(records);
    return {
      generatedAt: this.nowIso(),
      ...(filters.taskId ? { taskId: filters.taskId } : {}),
      recordsCount: records.length,
      ...summary,
      ...(includeRecords ? { records } : {}),
      provenance: {
        providerConfirmed: false,
        exact: false,
        note: 'Execution-reported usage attributed by task/attempt. Configured prices are calculations, not supplier invoices.'
      }
    };
  }

  _taskCoverage(taskId = null) {
    const tasks = taskId
      ? this.db.all('SELECT id, state FROM tasks WHERE id = ?', taskId)
      : this.db.all('SELECT id, state FROM tasks ORDER BY created_at ASC, id ASC');
    if (taskId && tasks.length === 0) throw new WbxError('NOT_FOUND', `Task not found: ${taskId}`, { status: 404 });
    const taskIds = tasks.map((task) => task.id);
    const attempts = taskIds.length > 0
      ? this.db.all(
        `SELECT a.id, a.task_id, a.number, a.state,
           CASE WHEN u.idempotency_key IS NULL THEN 0 ELSE 1 END AS attributed
         FROM attempts a
         LEFT JOIN task_usage_attribution u ON u.task_id = a.task_id AND u.attempt_id = a.id
         ${taskId ? 'WHERE a.task_id = ?' : ''}
         ORDER BY a.task_id ASC, a.number ASC, a.id ASC`,
        ...(taskId ? [taskId] : [])
      )
      : [];
    const missing = attempts.filter((attempt) => !attempt.attributed).map((attempt) => ({
      taskId: attempt.task_id,
      attemptId: attempt.id,
      number: attempt.number,
      state: attempt.state
    }));
    const coverage = {
      status: attempts.length === 0 ? 'no_attempts' : missing.length === 0 ? 'complete' : (missing.length === attempts.length ? 'missing' : 'partial'),
      attemptsTotal: attempts.length,
      attemptsAttributed: attempts.length - missing.length,
      attemptsMissing: missing.length,
      missingAttempts: missing,
      tasksTotal: tasks.length,
      note: coverageNote(attempts.length, missing.length)
    };
    return { tasks, attempts, missing, coverage };
  }

  getTaskUsage(taskId, { includeRecords = true, limit = 5000 } = {}) {
    if (!taskId) throw new WbxError('TASK_ID_REQUIRED', 'taskId is required', { status: 400 });
    const coverage = this._taskCoverage(taskId);
    const records = this._recordsWhere({ taskId, limit });
    return {
      scope: { kind: 'task', taskId },
      generatedAt: this.nowIso(),
      coverage: coverage.coverage,
      recordsCount: records.length,
      ...summarizeUsageRecords(records),
      byModel: groupRecords(records, modelKey, modelFields),
      byTask: groupRecords(records, (record) => record.taskId, taskFields),
      ...(includeRecords ? { records } : {}),
      provenance: {
        providerConfirmed: false,
        exact: false,
        note: 'Execution-reported usage attributed to one task. Missing attempts and unknown values are preserved; no shared-pool balance difference is attributed to this task.'
      }
    };
  }

  getUsageSummary({ includeTaskGroups = true, includeModelGroups = true, includeRecords = false, limit = 50000 } = {}) {
    const coverage = this._taskCoverage(null);
    const records = this._recordsWhere({ limit });
    const tasksWithoutUsage = coverage.tasks.filter((task) => !records.some((record) => record.taskId === task.id));
    return {
      scope: { kind: 'all' },
      generatedAt: this.nowIso(),
      coverage: {
        ...coverage.coverage,
        tasksWithoutUsage,
        tasksWithUsage: coverage.tasks.length - tasksWithoutUsage.length
      },
      recordsCount: records.length,
      ...summarizeUsageRecords(records),
      ...(includeModelGroups ? { byModel: groupRecords(records, modelKey, modelFields) } : {}),
      ...(includeTaskGroups ? { byTask: groupRecords(records, (record) => record.taskId, taskFields) } : {}),
      ...(includeRecords ? { records } : {}),
      provenance: {
        providerConfirmed: false,
        exact: false,
        note: 'Aggregated execution-reported usage. Unknown values are never converted to zero and currencies are never added together.'
      }
    };
  }

  listUnattributedTasks({ limit = 1000 } = {}) {
    const bound = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 1000, 10000));
    const rows = this.db.all(
      `SELECT t.id AS task_id, t.state,
         (SELECT COUNT(*) FROM attempts a WHERE a.task_id = t.id) AS attempts_total,
         (SELECT COUNT(*) FROM attempts a WHERE a.task_id = t.id
            AND NOT EXISTS (SELECT 1 FROM task_usage_attribution u WHERE u.task_id = a.task_id AND u.attempt_id = a.id)) AS attempts_missing
       FROM tasks t
       WHERE NOT EXISTS (SELECT 1 FROM task_usage_attribution u WHERE u.task_id = t.id)
       ORDER BY t.created_at ASC, t.id ASC LIMIT ?`,
      bound
    );
    return rows.map((row) => ({
      taskId: row.task_id,
      state: row.state,
      attemptsTotal: row.attempts_total,
      attemptsMissing: row.attempts_missing,
      reason: row.attempts_total === 0 ? 'no_attempts_yet' : 'no_usage_attribution_records'
    }));
  }

  listMissingUsageItems({ limit = 1000 } = {}) {
    const coverage = this._taskCoverage(null);
    const bound = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 1000, 10000));
    return {
      generatedAt: this.nowIso(),
      tasks: this.listUnattributedTasks({ limit: bound }),
      missingAttempts: coverage.missing.slice(0, bound),
      coverage: coverage.coverage,
      note: 'Tasks without attempts are not usage failures; they are kept separate from attempts whose result has no attribution record.'
    };
  }

  listAdmissionRefs({ taskId = null, attemptId = null, stage = null, limit = 2000 } = {}) {
    const clauses = [];
    const params = [];
    if (taskId) {
      clauses.push('task_id = ?');
      params.push(taskId);
    }
    if (attemptId) {
      clauses.push('attempt_id = ?');
      params.push(attemptId);
    }
    if (stage) {
      clauses.push('stage = ?');
      params.push(stage);
    }
    const bound = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 2000, 10000));
    const rows = this.db.all(
      `SELECT * FROM task_quota_admission_refs${clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      ...params, bound
    );
    return rows.map((row) => parseJson(row.ref_json, null)).filter(Boolean);
  }

  _snapshotFromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      sourceKey: row.source_key,
      kind: row.kind,
      known: Boolean(row.known),
      availability: row.availability,
      exhausted: Boolean(row.exhausted),
      remaining: row.remaining,
      limit: row.limit_value,
      used: row.used,
      amount: row.amount,
      unit: row.unit,
      dimension: row.dimension,
      valueKind: row.value_kind,
      observedAt: row.observed_at,
      capturedAt: row.captured_at,
      capturedMs: row.captured_ms,
      stale: Boolean(row.stale),
      ttlMs: row.ttl_ms,
      sequence: row.sequence,
      provenanceId: row.raw_provenance_id
    };
  }

  _snapshotFor(execution) {
    const sourceKey = `quota:${safeId(execution.executorId, 'executor')}`;
    const row = this.db.get(
      `SELECT * FROM resource_snapshots
       WHERE kind = 'quota' AND source_key = ? AND accepted = 1
       ORDER BY captured_ms DESC, sequence DESC, id DESC LIMIT 1`,
      sourceKey
    );
    if (!row) return { snapshot: null, digest: null, sourceKey };
    const snapshot = this._snapshotFromRow(row);
    return { snapshot, digest: sha256(canonicalJson(snapshot)), sourceKey };
  }

  _policyFor(policy) {
    try {
      return effectivePolicy(policy ?? {});
    } catch {
      return isPlainObject(policy) ? policy : {};
    }
  }

  _pricePolicyFor(execution) {
    const pricing = this._pricingFor(execution);
    const view = pricingView(pricing);
    return {
      ...view,
      free: view.known && view.inputPerMillion === 0 && view.outputPerMillion === 0,
      notes: typeof pricing?.notes === 'string' ? pricing.notes : null,
      modelId: execution.modelId,
      providerId: execution.providerId,
      note: 'Policy derived from configured model prices. It is not a supplier quote or purchase receipt.'
    };
  }

  recordAdmissionRef(input = {}) {
    const taskId = typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId : null;
    if (!taskId) throw new WbxError('TASK_ID_REQUIRED', 'taskId is required for a quota admission reference', { status: 400 });
    const attemptId = typeof input.attemptId === 'string' && input.attemptId.trim() ? input.attemptId : null;
    const stage = sanitizeCode(input.stage ?? 'unknown', 'unknown');
    const execution = this._execution(input);
    const policy = this._policyFor(input.policy);
    const pricePolicy = this._pricePolicyFor(execution);
    const { snapshot, digest: snapshotDigest } = this._snapshotFor(execution);
    const id = `qar_${sha256(canonicalJson({ taskId, attemptId, stage })).slice(0, 32)}`;
    const existing = this.db.get('SELECT ref_json FROM task_quota_admission_refs WHERE id = ?', id);
    if (existing) return { recorded: false, duplicate: true, ref: parseJson(existing.ref_json, null) };
    const createdAt = this.nowIso();
    const ref = {
      schemaVersion: 1,
      id,
      stage,
      taskId,
      attemptId,
      createdAt,
      evaluatedAt: toIso(input.evaluatedAt) ?? createdAt,
      observedAt: snapshot?.observedAt ?? null,
      snapshotId: snapshot?.id ?? null,
      snapshotSourceKey: snapshot?.sourceKey ?? `quota:${safeId(execution.executorId, 'executor')}`,
      executorId: execution.executorId,
      providerId: execution.providerId,
      modelId: execution.modelId,
      reasoningEffort: execution.reasoningEffort,
      execution,
      policy,
      policyDigest: sha256(canonicalJson(policy)),
      pricePolicy,
      pricePolicyDigest: sha256(canonicalJson(pricePolicy)),
      snapshot,
      snapshotDigest,
      admission: {
        allowed: input.allowed !== false,
        blockedCode: input.blockedCode ? sanitizeCode(input.blockedCode, 'DISPATCH_BLOCKED') : null,
        blockedReason: typeof input.blockedReason === 'string' ? sanitizeText(input.blockedReason, 500) : null,
        basis: snapshot ? 'configured_policy_and_observed_quota_snapshot' : 'configured_policy_only_quota_snapshot_missing',
        quotaEnforced: false,
        note: 'Admission reference records local policy evaluation and the latest known quota snapshot. It is not a reservation, purchase order, or provider charge receipt.'
      },
      providerReceipt: null,
      billingReceipt: null,
      providerVerified: false,
      billingVerified: false
    };
    ref.refDigest = sha256(canonicalJson(ref));
    this.db.run(
      `INSERT INTO task_quota_admission_refs(
         id, task_id, attempt_id, stage, created_at, evaluated_at, observed_at, snapshot_id, snapshot_source_key,
         snapshot_digest, policy_digest, price_policy_digest, ref_digest, allowed, blocked_code, ref_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, taskId, attemptId, stage, createdAt, ref.evaluatedAt, ref.observedAt, snapshot?.id ?? null, snapshot?.sourceKey ?? `quota:${safeId(execution.executorId, 'executor')}`,
      snapshotDigest, ref.policyDigest, ref.pricePolicyDigest, ref.refDigest, ref.admission.allowed ? 1 : 0, ref.admission.blockedCode,
      canonicalJson(ref)
    );
    return { recorded: true, duplicate: false, ref };
  }

  verifyQuotaAdmissionRef(refOrId) {
    let ref = refOrId;
    if (typeof refOrId === 'string') {
      const row = this.db.get('SELECT ref_json, ref_digest FROM task_quota_admission_refs WHERE id = ?', refOrId);
      if (!row) return { valid: false, checks: [{ name: 'stored_reference', ok: false, reason: 'not_found' }] };
      ref = parseJson(row.ref_json, null);
    }
    if (!isPlainObject(ref)) return { valid: false, checks: [{ name: 'reference_shape', ok: false }] };
    const checks = [];
    const add = (name, ok, expected = undefined, actual = undefined) => checks.push({ name, ok, ...(expected === undefined ? {} : { expected }), ...(actual === undefined ? {} : { actual }) });
    const policyDigest = sha256(canonicalJson(ref.policy));
    add('policyDigest', policyDigest === ref.policyDigest, ref.policyDigest, policyDigest);
    const pricePolicyDigest = sha256(canonicalJson(ref.pricePolicy));
    add('pricePolicyDigest', pricePolicyDigest === ref.pricePolicyDigest, ref.pricePolicyDigest, pricePolicyDigest);
    const snapshotDigest = ref.snapshot === null ? null : sha256(canonicalJson(ref.snapshot));
    add('snapshotDigest', snapshotDigest === ref.snapshotDigest, ref.snapshotDigest, snapshotDigest);
    if (ref.snapshot?.id !== null && ref.snapshot?.id !== undefined) {
      const row = this.db.get('SELECT * FROM resource_snapshots WHERE id = ?', ref.snapshot.id);
      if (!row) add('stored_snapshot', false, ref.snapshot.id, null);
      else {
        const storedSnapshot = this._snapshotFromRow(row);
        add('stored_snapshot_digest', storedSnapshot !== null && sha256(canonicalJson(storedSnapshot)) === ref.snapshotDigest);
      }
    }
    const { refDigest: storedDigest, ...unsigned } = ref;
    const recomputed = sha256(canonicalJson(unsigned));
    add('refDigest', recomputed === storedDigest, storedDigest, recomputed);
    return { valid: checks.every((check) => check.ok), checks, providerVerified: false, billingVerified: false };
  }

  admissionStats() {
    const total = this.db.get('SELECT COUNT(*) AS count FROM task_quota_admission_refs')?.count ?? 0;
    const withSnapshot = this.db.get('SELECT COUNT(*) AS count FROM task_quota_admission_refs WHERE snapshot_id IS NOT NULL')?.count ?? 0;
    const blocked = this.db.get('SELECT COUNT(*) AS count FROM task_quota_admission_refs WHERE allowed = 0')?.count ?? 0;
    return {
      total,
      withSnapshot,
      withoutSnapshot: total - withSnapshot,
      blocked,
      providerVerified: false,
      billingVerified: false,
      note: 'Local admission references only. No provider purchase, reservation, or charge receipt is represented.'
    };
  }

  listTaskGroups() {
    const records = this._recordsWhere({ limit: 50000 });
    return groupRecords(records, (record) => record.taskId, taskFields);
  }

  listModelGroups({ taskId = null } = {}) {
    const records = this._recordsWhere({ taskId, limit: 50000 });
    return groupRecords(records, modelKey, modelFields);
  }

  validateBillingReconciliation(input) {
    return validateBillingReconciliationInput(input);
  }

  reconcileWithBill(input, { taskId = null, limit = 50000 } = {}) {
    return reconcileUsageWithBill(input, this._recordsWhere({ taskId, limit }));
  }
}

function coverageNote(attemptsTotal, attemptsMissing) {
  if (attemptsTotal === 0) return 'No attempt exists yet; usage does not apply.';
  if (attemptsMissing === 0) return 'Every attempt has an attribution record. Token/cost completeness is reported separately.';
  return `${attemptsMissing} of ${attemptsTotal} attempts have no attribution record. Missing values stay unknown, never zero.`;
}
