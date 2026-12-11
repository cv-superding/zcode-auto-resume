// Embedded into the exact-version client only after its native methods are checked.
export function installTerminalRetryPrototype(prototype) {
  const entries = new WeakMap();
  const automatic = 'auto-resume-terminal';
  function entry(owner) {
    let value = entries.get(owner);
    if (value) return value;
    const fs = require('node:fs');
    const path = require('node:path');
    const os = require('node:os');
    let directory = process.env.ZCODE_AUTO_RESUME_DATA || process.env.ZCODE_PLUGIN_DATA;
    if (!directory) {
      const base = path.join(os.homedir(), '.zcode', 'cli', 'plugins', 'data');
      let candidates = [];
      try { candidates = fs.readdirSync(base).filter(name => name.startsWith('zcode-auto-resume@') && fs.statSync(path.join(base, name)).isDirectory()); } catch { /* Standalone CLI install. */ }
      directory = candidates.length === 1 ? path.join(base, candidates[0]) : candidates.length === 0 ? path.join(os.homedir(), '.zcode', 'auto-resume') : null;
    }
    value = { controller: null, foregroundExecutionId: null, restrictions: null, serial: 0, generation: 0, release: null };
    const sessionId = owner.sessionId;
    function readSettings() {
      if (!directory) return { enabled: false };
      function json(name) {
        try {
          const value = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid terminal retry settings');
          return value;
        } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
      }
      const config = json('config.json');
      const state = json('state.json');
      return { ...config, enabled: config.enabled !== false && state.enabled !== false, pausedUntil: state.pausedUntil, terminalRetryResetAt: state.terminalRetryResetAt };
    }
    function idle() {
      return !owner.shuttingDown && !owner.shutdownSignal?.aborted && !owner.hasActiveOrQueuedTurnWork();
    }
    const controller = createTerminalRetryController({
      readSettings,
      isCurrent: () => owner.sessionId === sessionId && !owner.shuttingDown && !owner.shutdownSignal?.aborted,
      isIdle: idle,
      submit: (text, options) => {
        // No await between this check and native reservation/admission: never take a V4 lease.
        if (!idle()) return { kind: 'rejected', reason: 'busy' };
        return owner.admitPrompt(text, undefined, { ...options, ...value.restrictions });
      },
      report: snapshot => {
        if (snapshot.event === 'scheduled' && !value.release && owner.trackResidencyBlockingWork) {
          let release;
          const held = new Promise(resolve => { release = resolve; });
          value.release = release;
          owner.trackResidencyBlockingWork(held);
        }
        if (['cancelled', 'exhausted'].includes(snapshot.event) && value.release) {
          value.release();
          value.release = null;
        }
        owner.logger?.info?.('Auto-resume terminal recovery', { event: 'auto_resume.terminal.' + snapshot.event, sessionId, attempts: snapshot.attempts, pendingAt: snapshot.pendingAt, reason: snapshot.reason });
        if (!directory) return;
        const folder = path.join(directory, 'terminal-status');
        fs.mkdirSync(folder, { recursive: true });
        const target = path.join(folder, String(sessionId).replace(/[^a-z0-9_.-]/gi, '_') + '.json');
        const temp = target + '.' + process.pid + '.tmp';
        try {
          fs.writeFileSync(temp, JSON.stringify({ ...snapshot, sessionId, pid: process.pid, updatedAt: Date.now() }));
          fs.renameSync(temp, target);
        } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
      },
    });
    value.controller = controller;
    entries.set(owner, value);
    owner.shutdownSignal?.addEventListener('abort', () => controller.invalidate('session-closed'), { once: true });
    return value;
  }
  for (const name of ['executeTurn', 'admitPrompt', 'enqueueDeferredInput', 'steerTurn']) {
    const original = prototype[name];
    prototype[name] = function (...args) {
      const source = name === 'executeTurn' || name === 'admitPrompt' ? args[2]?.inputSource : args[0]?.inputSource;
      const value = entries.get(this);
      if (value && source !== automatic) {
        value.generation += 1;
        value.controller.invalidate('real-input');
      }
      return original.apply(this, args);
    };
  }
  const execute = prototype.executeTurnCommand;
  prototype.executeTurnCommand = function (...args) {
    const options = args[2] || {};
    if (options.inputSource === automatic) {
      const value = entries.get(this);
      if (value) value.foregroundExecutionId = this.activeForegroundExecution?.foregroundExecutionId;
    }
    // Ordinary Desktop input carries native intent. Scheduled automation, off-peak,
    // background, and workflow deliveries require their own scheduler-owned retry
    // lifecycle and are intentionally not resubmitted through ordinary admission.
    const intent = options.intent;
    const ordinary = intent?.inputOrigin === 'desktop' && intent.kind === 'sendText'
      && !options.inputSource && !options.automationId && !options.offPeakTaskId && !options.offPeakExecutionId
      && !options.backgroundSubagentResultConsumed && !options.workflowResultConsumed && !options.modelExecution
      && !intent.source && !intent.botGroupSource && !intent.botDeliveryTarget;
    if (!ordinary) return execute.apply(this, args);
    let value;
    try {
      const selection = options.intent?.modelSelection
        ?? ('executionSelection' in options ? options.executionSelection : this.getSessionModelSelection?.());
      if (!selection || typeof selection.providerId !== 'string' || !selection.providerId
        || typeof selection.modelId !== 'string' || !selection.modelId) return execute.apply(this, args);
      const executionSelection = structuredClone(selection);
      value = entry(this);
      value.foregroundExecutionId = this.activeForegroundExecution?.foregroundExecutionId;
      value.restrictions = { executionSelection, ...(options.toolDisallowlist ? { toolDisallowlist: [...options.toolDisallowlist] } : {}) };
    } catch { return execute.apply(this, args); }
    const id = String(args[3]?.turnId ?? options.inputId ?? ('native-' + ++value.serial));
    const generation = value.generation;
    return Promise.resolve(execute.apply(this, args)).then(
      result => { if (generation === value.generation) value.controller.succeeded(); return result; },
      error => {
        if (generation === value.generation && !options.abortSignal?.aborted) value.controller.failed({ turnId: id, error });
        throw error;
      },
    );
  };
  const stop = prototype.stopActiveForegroundExecution;
  prototype.stopActiveForegroundExecution = function (options = {}) {
    const result = stop.call(this, options);
    const value = entries.get(this);
    if (value && (result.kind === 'stopped' || result.kind === 'idle'
      && (options.expectedForegroundExecutionId === undefined || options.expectedForegroundExecutionId === value.foregroundExecutionId))) {
      value.generation += 1;
      value.controller.invalidate('manual-stop');
    }
    return result;
  };
}
