export class Executor {
  constructor({ config, logger = null, guard = null }) {
    this.config = config;
    this.logger = logger;
    this.guard = guard;
    this.type = config.type;
  }

  async execute(_context) {
    throw new Error('Executor.execute must be implemented');
  }

  async resume(context) {
    return this.execute(context);
  }

  async cancel(_context) {
    return { confirmed: false, reason: 'cancel_not_supported' };
  }

  async quota() {
    return { known: false, remaining: null, unit: null, source: null, note: 'Quota is not exposed by this executor.' };
  }
}
