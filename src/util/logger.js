const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function timestamp() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

export class Logger {
  constructor({ level = 'info', stream = process.stderr } = {}) {
    this.level = level;
    this.stream = stream;
  }

  #write(level, args) {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const parts = args.map((arg) => {
      if (arg instanceof Error) return arg.stack || arg.message;
      if (typeof arg === 'object') {
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      }
      return String(arg);
    });
    this.stream.write(`${timestamp()} ${level.toUpperCase().padEnd(5)} ${parts.join(' ')}\n`);
  }

  debug(...args) { this.#write('debug', args); }
  info(...args) { this.#write('info', args); }
  warn(...args) { this.#write('warn', args); }
  error(...args) { this.#write('error', args); }
  child() { return this; }
}

export function createLogger(level) {
  return new Logger({ level: level || process.env.ONSEARCH_LOG_LEVEL || 'info' });
}

export const silentLogger = new Logger({
  level: 'error',
  stream: { write() {} }
});
