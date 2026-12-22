import { ResourceMonitor } from './monitor.mjs';
import { TaskUsageStore, validateBillingReconciliationInput } from './usage.mjs';

/**
 * Facade intended for gateway/runtime wiring. All read methods delegate to
 * ResourceMonitor and are pure read-only calls: they never contact a
 * provider or mutate resource snapshots.
 */
export class ResourceService {
  constructor(options = {}) {
    this.monitor = options.monitor ?? new ResourceMonitor(options);
    this.config = options.config ?? this.monitor.config ?? {};
    this.db = options.db ?? this.monitor.db;
    this.usage = new TaskUsageStore({ db: this.db, config: this.config, now: options.now });
  }

  getTaskUsage(taskId, options = {}) {
    return this.usage.getTaskUsage(taskId, options);
  }

  getUsageSummary(options = {}) {
    return this.usage.getUsageSummary(options);
  }

  listUnattributedTasks(options = {}) {
    return this.usage.listUnattributedTasks(options);
  }

  listMissingUsageItems(options = {}) {
    return this.usage.listMissingUsageItems(options);
  }

  listAdmissionRefs(options = {}) {
    return this.usage.listAdmissionRefs(options);
  }

  verifyQuotaAdmissionRef(refOrId) {
    return this.usage.verifyQuotaAdmissionRef(refOrId);
  }

  validateBillingReconciliation(input) {
    return validateBillingReconciliationInput(input);
  }

  reconcileUsageWithBill(input, options = {}) {
    return this.usage.reconcileWithBill(input, options);
  }

  listQuotas(options = {}) {
    return this.monitor.listQuotas(options);
  }

  listCreditBalances(options = {}) {
    return this.monitor.listCreditBalances(options);
  }

  getCapacity() {
    return this.monitor.getCapacity();
  }

  collectOnce(options = {}) {
    return this.monitor.collectOnce(options);
  }

  start() {
    this.monitor.start();
    return this;
  }

  async stop() {
    await this.monitor.stop();
    return this;
  }

  stats() {
    return this.monitor.stats();
  }

  listSnapshots(options = {}) {
    return this.monitor.listSnapshots(options);
  }

  listCollectionErrors(options = {}) {
    return this.monitor.listCollectionErrors(options);
  }

  calculateModelCost(input) {
    return this.monitor.calculateModelCost(input);
  }

  canEnforceHardCostCap(sourceKeyOrCapability) {
    return this.monitor.canEnforceHardCostCap(sourceKeyOrCapability);
  }

  hardCostCapDecision(sourceKey, options = {}) {
    return this.monitor.hardCostCapDecision(sourceKey, options);
  }

  requireHardCostCap(sourceKey, options = {}) {
    return this.monitor.requireHardCostCap(sourceKey, options);
  }
}

export function createResourceService(options = {}) {
  return new ResourceService(options);
}

export { ResourceMonitor };
