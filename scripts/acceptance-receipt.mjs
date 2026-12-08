import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_ACCEPTANCE_ITEMS = 8;
export const MAX_ACCEPTANCE_ITEM_LENGTH = 4096;
const ARTIFACT_CHECK_MS = 1000;

function commandText(value) {
  return value.replaceAll('\r\n', '\n').trim();
}

function readItems(plan, key, normalize) {
  if (!Object.hasOwn(plan, key)) return [];
  const values = plan[key];
  if (!Array.isArray(values) || values.length > MAX_ACCEPTANCE_ITEMS) {
    throw new Error('acceptance.' + key + ' must be an array of at most ' + MAX_ACCEPTANCE_ITEMS + ' strings.');
  }
  const items = values.map((value, index) => {
    if (typeof value !== 'string' || value.length > MAX_ACCEPTANCE_ITEM_LENGTH * 2 ||
        !value.trim() || value.includes('\0') ||
        [...value].length > MAX_ACCEPTANCE_ITEM_LENGTH) {
      throw new Error('acceptance.' + key + '[' + index + '] must be a nonempty string of at most ' +
        MAX_ACCEPTANCE_ITEM_LENGTH + ' characters without NUL.');
    }
    return normalize(value);
  });
  return [...new Set(items)];
}

function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
      Object.keys(plan).some((key) => !['commands', 'artifacts'].includes(key))) {
    throw new Error('acceptance must be an object with commands and/or artifacts arrays.');
  }
  const commands = readItems(plan, 'commands', commandText);
  const artifacts = readItems(plan, 'artifacts', (value) => value.trim());
  if (!commands.length && !artifacts.length) throw new Error('acceptance must include at least one command or artifact.');
  return { commands, artifacts };
}

export function parseAcceptanceTask(prompt, mode, plan) {
  const openings = [...prompt.matchAll(/^ {0,3}```codex-acceptance[ \t]*(?:\r?\n|$)/gm)];
  if (!openings.length && plan === undefined) return { prompt };
  if (mode === 'review') throw new Error('Acceptance plans require run or reply.');

  if (openings.length) {
    if (plan !== undefined || openings.length !== 1) {
      throw new Error('Supply exactly one acceptance plan.');
    }
    const [opening] = openings;
    const body = prompt.slice(opening.index + opening[0].length);
    const closing = /^ {0,3}```[ \t]*\r?$/m.exec(body);
    if (!closing || body.slice(closing.index + closing[0].length).trim()) {
      throw new Error('Finish the prompt with one closed codex-acceptance block.');
    }
    try {
      plan = JSON.parse(body.slice(0, closing.index));
    } catch {
      throw new Error('codex-acceptance must contain valid JSON.');
    }
    prompt = prompt.slice(0, opening.index).trimEnd();
  }

  const acceptance = normalizePlan(plan);
  const instructions = [];
  if (acceptance.commands.length) {
    instructions.push('任务收尾时，从本轮指定工作目录逐条原样执行以下命令。每条使用独立的 shell 工具调用，' +
      '等待退出，再报告结果。修复后重跑相关命令。遇到权限限制或无法执行时，在结果中说明。\n' +
      acceptance.commands.map((value) => '- ' + JSON.stringify(value)).join('\n'));
  }
  if (acceptance.artifacts.length) {
    instructions.push('本轮应生成或更新以下文件。相对路径以本轮指定工作目录为准。\n' +
      acceptance.artifacts.map((value) => '- ' + JSON.stringify(value)).join('\n'));
  }
  return { prompt: [prompt, ...instructions].filter(Boolean).join('\n\n'), acceptance };
}

function renderedArguments(value) {
  // Codex prints shell argv using shlex. Read its quoting, without interpreting shell syntax.
  const part = /[ \t]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[^\r\n]|[^ \t\r\n'"\\;&|<>()#]+/gy;
  const args = [];
  let word;
  while (part.lastIndex < value.length) {
    const match = part.exec(value);
    if (!match) return [];
    const [text] = match;
    if (/^[ \t]/.test(text)) {
      if (word !== undefined) args.push(word);
      word = undefined;
      continue;
    }
    word ??= '';
    if (text[0] === "'") word += text.slice(1, -1);
    else if (text[0] === '"') word += text.slice(1, -1).replace(/\\([$"\x60\\])/g, '$1');
    else if (text[0] === '\\') word += text.slice(1);
    else word += text;
  }
  if (word !== undefined) args.push(word);
  return args;
}

function shellPayload(args) {
  if (args.length < 3 || args.some((arg) => typeof arg !== 'string')) return '';
  const shell = path.win32.basename(args[0]).toLowerCase();
  const flag = args.at(-2).toLowerCase();
  const options = args.slice(1, -2).map((value) => value.toLowerCase());
  const powershell = /^(?:powershell|pwsh)(?:\.exe)?$/.test(shell);
  if (powershell && ['-command', '-c'].includes(flag) && options.every((value) =>
    ['-nologo', '-noprofile', '-noninteractive'].includes(value))) return args.at(-1);
  const posix = /^(?:sh|bash|zsh|dash)(?:\.exe)?$/.test(shell);
  if (posix && ['-c', '-lc', '-fc', '-lfc'].includes(flag) && !options.length) return args.at(-1);
  return '';
}

function matchingCommand(commands, value) {
  if (typeof value === 'string') {
    const text = commandText(value);
    if (commands.has(text)) return text;
    value = renderedArguments(text);
  }
  if (!Array.isArray(value)) return '';
  const payload = commandText(shellPayload(value));
  return commands.has(payload) ? payload : '';
}

async function artifactStamp(file) {
  try {
    const stat = await fs.stat(file, { bigint: true });
    if (!stat.isFile()) return 'other';
    return {
      stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
    };
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : 'unavailable';
  }
}

function artifactStatus(before, after) {
  if (after === 'missing') return 'missing';
  if (after === 'other') return 'other';
  if (after === 'unavailable' || before === 'unavailable') return 'unavailable';
  if (before === 'missing' || before === 'other') return 'created';
  return before.stamp === after.stamp ? 'unchanged' : 'updated';
}

export function createAcceptanceTracker(plan, cwd) {
  const commands = new Map(plan.commands.map((command) => [command, { status: 'unobserved' }]));
  const active = new Map();
  const files = [...new Map(plan.artifacts.map((name) => {
    const file = path.resolve(cwd, name);
    return [file, { name, file }];
  })).values()];

  async function snapshot() {
    if (!files.length) return [];
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, ARTIFACT_CHECK_MS, 'unavailable'); });
    try {
      return await Promise.all(files.map(({ file }) => Promise.race([artifactStamp(file), deadline])));
    } finally {
      clearTimeout(timer);
    }
  }

  function record(event) {
    const { item, type } = event;
    if (!commands.size || item?.type !== 'command_execution' || typeof item.id !== 'string' ||
        !['item.started', 'item.completed'].includes(type)) return;
    const command = matchingCommand(commands, item.command);
    if (type === 'item.started') {
      if (!command || active.has(item.id)) return;
      const attempt = { status: 'in_progress' };
      active.set(item.id, attempt);
      commands.set(command, attempt);
      return;
    }
    const attempt = active.get(item.id);
    active.delete(item.id);
    if (!command || (attempt && commands.get(command) !== attempt)) return;
    const exitCode = item.exit_code ?? item.exitCode;
    commands.set(command, {
      exitCode: Number.isInteger(exitCode) ? exitCode : undefined,
      status: item.status,
    });
  }

  async function finish(before) {
    const after = await snapshot();
    return {
      commands: [...commands].map(([name, evidence]) => ({ name, ...evidence })),
      artifacts: files.map(({ name }, i) => ({ name, status: artifactStatus(before[i], after[i]) })),
    };
  }

  return { snapshot, record, finish };
}

export function unobservedAcceptance(plan) {
  if (!plan) return undefined;
  return {
    commands: plan.commands.map((name) => ({ name, status: 'unobserved' })),
    artifacts: plan.artifacts.map((name) => ({ name, status: 'unavailable' })),
  };
}
