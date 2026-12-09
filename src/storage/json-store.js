import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function writeFileAtomic(filePath, data) {
  await ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await fs.open(tmpPath, 'wx');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(tmpPath, filePath);
        return;
      } catch (error) {
        if (!TRANSIENT_RENAME_ERRORS.has(error.code) || attempt >= 6) throw error;
        await sleep(25 * (attempt + 1));
      }
    }
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readFileBuffer(filePath) {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function listFiles(dir, prefix) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
      .map((entry) => path.join(dir, entry.name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export class JsonStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.defaultValue = options.defaultValue ?? [];
    this.backupDir = options.backupDir ?? null;
    this.backupIntervalMs = options.backupIntervalMs ?? 0;
    this.backupCount = options.backupCount ?? 3;
    this.logger = options.logger ?? console;
    this.validate = options.validate ?? (() => true);
    this.lastBackupAt = 0;
    this.writeChain = Promise.resolve();
    this.pending = 0;
    this.lastError = null;
  }

  get baseName() {
    return path.basename(this.filePath);
  }

  async #parseFile(filePath) {
    let text;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const value = JSON.parse(text);
      if (!this.validate(value)) return null;
      return value;
    } catch {
      return null;
    }
  }

  async #recover() {
    const fatal = [];
    const candidates = [];

    if (this.backupDir) {
      const base = this.baseName.replace(/\.json$/i, '');
      const backupFiles = await listFiles(this.backupDir, `${base}-`);
      for (const file of backupFiles) {
        try {
          const stat = await fs.stat(file);
          candidates.push({ file, mtime: stat.mtimeMs, kind: 'backup' });
        } catch { /* ignore */ }
      }
    }

    const dir = path.dirname(this.filePath);
    const tmpFiles = await listFiles(dir, `${this.baseName}.`);
    for (const file of tmpFiles) {
      if (!file.endsWith('.tmp')) continue;
      try {
        const stat = await fs.stat(file);
        candidates.push({ file, mtime: stat.mtimeMs, kind: 'tmp' });
      } catch { /* ignore */ }
    }

    candidates.sort((a, b) => b.mtime - a.mtime);

    for (const candidate of candidates) {
      const value = await this.#parseFile(candidate.file);
      if (value !== null) {
        this.logger.warn?.(`${this.baseName}: recuperado de ${candidate.kind} ${candidate.file}`);
        await writeFileAtomic(this.filePath, `${JSON.stringify(value)}\n`);
        return { value, recovered: true };
      }
      fatal.push(candidate.file);
    }

    if (fatal.length > 0) {
      this.logger.warn?.(`${this.baseName}: nenhum candidato de recuperação válido`);
    }
    return { value: this.defaultValue, recovered: false };
  }

  async load() {
    const existing = await this.#parseFile(this.filePath);
    if (existing !== null) {
      await this.#cleanupTempFiles();
      return { value: existing, recovered: false };
    }

    let corrupt = false;
    try {
      const stat = await fs.stat(this.filePath);
      if (stat.isFile() && stat.size > 0) corrupt = true;
    } catch { /* missing */ }

    if (corrupt) {
      const corruptPath = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        await fs.rename(this.filePath, corruptPath);
        this.logger.warn?.(`${this.baseName}: arquivo inválido preservado em ${corruptPath}`);
      } catch { /* ignore */ }
    }

    const result = await this.#recover();
    await this.#cleanupTempFiles();
    return result;
  }

  async #cleanupTempFiles() {
    const dir = path.dirname(this.filePath);
    const files = await listFiles(dir, `${this.baseName}.`);
    await Promise.all(files.filter((file) => file.endsWith('.tmp')).map((file) => fs.rm(file, { force: true }).catch(() => {})));
  }

  async #backupIfDue() {
    if (!this.backupDir || this.backupIntervalMs <= 0) return;
    if (Date.now() - this.lastBackupAt < this.backupIntervalMs) return;
    try {
      const stat = await fs.stat(this.filePath);
      if (!stat.isFile() || stat.size === 0) return;
    } catch {
      return;
    }
    await ensureDir(this.backupDir);
    const base = this.baseName.replace(/\.json$/i, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(this.backupDir, `${base}-${stamp}.json`);
    try {
      await fs.copyFile(this.filePath, backupPath);
      this.lastBackupAt = Date.now();
      await this.#pruneBackups(base);
    } catch (error) {
      this.logger.warn?.(`${this.baseName}: falha ao criar backup: ${error.message}`);
    }
  }

  async #pruneBackups(base) {
    const files = await listFiles(this.backupDir, `${base}-`);
    files.sort();
    while (files.length > this.backupCount) {
      const oldest = files.shift();
      await fs.rm(oldest, { force: true }).catch(() => {});
    }
  }

  write(value) {
    const payload = `${JSON.stringify(value)}\n`;
    this.pending += 1;
    const task = this.writeChain.then(async () => {
      try {
        await this.#backupIfDue();
        await writeFileAtomic(this.filePath, payload);
        this.lastError = null;
      } catch (error) {
        this.lastError = error;
        throw error;
      } finally {
        this.pending -= 1;
      }
    });
    this.writeChain = task.catch(() => {});
    return task;
  }

  async drain() {
    await this.writeChain;
  }
}
