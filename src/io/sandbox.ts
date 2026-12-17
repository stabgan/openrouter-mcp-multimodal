import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { ErrorCode, ToolError } from '../errors.ts';

const MAX_PATH_LENGTH = 4096;

/**
 * Files an agent must never upload, even from inside the sandbox. The default
 * sandbox is the working directory, which is usually a project with secrets in it.
 */
const SECRET_NAME =
  /^(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|\.git-credentials|\.vault-token|credentials(\..*)?|service-account[^/]*\.json|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|keystore|p8))$/i;
const SECRET_SEGMENT = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker']);

const unsafe = (message: string): ToolError => new ToolError(ErrorCode.UNSAFE_PATH, message);

function inside(candidate: string, root: string): boolean {
  const [c, r] =
    process.platform === 'win32'
      ? [candidate.toLowerCase(), root.toLowerCase()]
      : [candidate, root];
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function check(input: string, label: string): void {
  if (typeof input !== 'string' || input.length === 0)
    throw unsafe(`${label} must be a non-empty string.`);
  if (input.length > MAX_PATH_LENGTH)
    throw unsafe(`${label} is longer than ${MAX_PATH_LENGTH} characters.`);
  if (input.includes('\0')) throw unsafe(`${label} contains a null byte.`);
}

/** True when a path names a credential file or lives under a secret directory. */
function secretPath(target: string, root?: string): boolean {
  const relative = root ? path.relative(root, target) : target;
  const segments = relative.split(path.sep).filter(Boolean);
  const rootSegments = root ? path.resolve(root).split(path.sep).filter(Boolean) : [];
  return (
    SECRET_NAME.test(path.basename(target)) ||
    segments.some((s) => SECRET_NAME.test(s) || SECRET_SEGMENT.has(s.toLowerCase())) ||
    rootSegments.some((s) => SECRET_NAME.test(s) || SECRET_SEGMENT.has(s.toLowerCase()))
  );
}

async function realOrSelf(p: string): Promise<string> {
  return fs.realpath(p).catch(() => path.resolve(p));
}

async function existingAncestor(dir: string): Promise<string> {
  for (let current = dir; ;) {
    try {
      await fs.access(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/** Resolve a caller-supplied path to read. Symlinks are resolved before the containment check. */
export async function resolveInputPath(input: string, cfg: Config): Promise<string> {
  check(input, 'Input path');
  if (cfg.unsafePaths) return path.resolve(input);
  const root = await realOrSelf(cfg.inputRoot);
  const absolute = path.resolve(root, input);
  // realpath fails for a missing file; the nearest existing ancestor still decides containment.
  const real = await fs.realpath(absolute).catch(async () => {
    const ancestor = await fs.realpath(await existingAncestor(absolute));
    return inside(ancestor, root) ? absolute : ancestor;
  });
  if (!inside(real, root)) {
    throw unsafe(
      'Input path is outside the allowed directory. Set OPENROUTER_INPUT_DIR to a wider root.',
    );
  }
  const relative = path.relative(root, real).split(path.sep);
  if (
    SECRET_NAME.test(path.basename(real)) ||
    relative.some((s) => SECRET_NAME.test(s) || SECRET_SEGMENT.has(s.toLowerCase()))
  ) {
    throw unsafe('Input path looks like a credentials file and will not be read.');
  }
  return real;
}

/** Read a sandboxed file, refusing anything over `maxBytes` before reading it. */
export async function readInputFile(
  input: string,
  cfg: Config,
  maxBytes: number,
): Promise<Uint8Array> {
  const real = await resolveInputPath(input, cfg);
  const file = Bun.file(real);
  if (!(await file.exists()))
    throw new ToolError(ErrorCode.INVALID_INPUT, `File not found: ${input}`);
  if (file.size > maxBytes) {
    throw new ToolError(
      ErrorCode.RESOURCE_TOO_LARGE,
      `File is ${file.size} bytes; the limit is ${maxBytes}.`,
    );
  }
  if (file.size === 0) throw new ToolError(ErrorCode.INVALID_INPUT, `File is empty: ${input}`);
  return file.bytes();
}

/** Resolve a caller-supplied path to write, creating parent directories inside the sandbox. */
export async function resolveOutputPath(input: string, cfg: Config): Promise<string> {
  check(input, 'save_path');
  const state = await realOrSelf(cfg.stateDir);
  const stateMessage = 'save_path cannot target the job state directory.';
  const secretMessage = 'save_path looks like a credentials file and will not be written.';
  if (cfg.unsafePaths) {
    const absolute = path.resolve(input);
    if (inside(absolute, state)) throw unsafe(stateMessage);
    if (secretPath(absolute)) throw unsafe(secretMessage);
    const dir = path.dirname(absolute);
    // A lexical state check misses symlinked ancestors: resolve the nearest
    // existing ancestor before creating anything, then check the created parent
    // and the final target after mkdir.
    const ancestorReal = await realOrSelf(await existingAncestor(dir));
    if (inside(ancestorReal, state)) throw unsafe(stateMessage);
    if (secretPath(ancestorReal)) throw unsafe(secretMessage);
    await fs.mkdir(dir, { recursive: true });
    const dirReal = await fs.realpath(dir);
    if (inside(dirReal, state)) throw unsafe(stateMessage);
    const finalPath = path.join(dirReal, path.basename(absolute));
    if (inside(finalPath, state)) throw unsafe(stateMessage);
    if (secretPath(finalPath)) throw unsafe(secretMessage);
    const finalReal = await realOrSelf(finalPath);
    if (inside(finalReal, state)) throw unsafe(stateMessage);
    if (secretPath(finalReal)) throw unsafe(secretMessage);
    return absolute;
  }
  const root = await realOrSelf(cfg.outputRoot);
  const candidate = path.resolve(root, input);
  const dir = path.dirname(candidate);
  const message =
    'save_path is outside the allowed directory. Set OPENROUTER_OUTPUT_DIR to a wider root.';
  if (!inside(candidate, root)) throw unsafe(message);
  if (inside(candidate, state)) throw unsafe(stateMessage);
  if (secretPath(candidate, root)) throw unsafe(secretMessage);
  // Resolve the nearest existing ancestor before creating anything, so a symlink
  // inside the root cannot make mkdir write outside it. An output root that does
  // not exist yet is created on demand: then the ancestor is a parent of the root.
  const ancestorReal = await realOrSelf(await existingAncestor(dir));
  if (!inside(ancestorReal, root) && !inside(root, ancestorReal)) throw unsafe(message);
  if (inside(ancestorReal, state)) throw unsafe(stateMessage);
  if (secretPath(ancestorReal, root)) throw unsafe(secretMessage);
  await fs.mkdir(dir, { recursive: true });
  const dirReal = await fs.realpath(dir);
  if (!inside(dirReal, root)) throw unsafe(message);
  if (inside(dirReal, state)) throw unsafe(stateMessage);
  const finalPath = path.join(dirReal, path.basename(candidate));
  if (inside(finalPath, state)) throw unsafe(stateMessage);
  if (secretPath(finalPath, root)) throw unsafe(secretMessage);
  return finalPath;
}

/** Write through a temp file and rename, so a reader never sees a partial file. */
export async function writeAtomic(target: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${target}.${process.pid}.${Bun.randomUUIDv7().slice(-12)}.tmp`;
  try {
    await fs.writeFile(tmp, data, { flag: 'wx' });
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new ToolError(
      ErrorCode.INTERNAL,
      `Could not write ${path.basename(target)}: ${(err as NodeJS.ErrnoException).code ?? 'write failed'}`,
      {},
      { cause: err },
    );
  }
}
