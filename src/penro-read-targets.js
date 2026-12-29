// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted to Pi messages and Shadow.
import { basename, posix } from 'node:path';
const toPosix = (p) => p.replaceAll('\\', '/').replace(/^@?[a-z]:\//, drive => drive.toUpperCase());

export function failedCalls(messages) {
  const failed = new Set();
  for (const message of messages) {
    if (message.isError) {
      if (message.toolCallId) failed.add(message.toolCallId);
      if (message.resultFor) failed.add(message.resultFor);
      for (const id of Object.keys(message.resultContents ?? {})) failed.add(id);
    }
    for (const [id, error] of Object.entries(message.resultErrors ?? {}))
      if (error) failed.add(id);
  }
  return failed;
}

const nonReadTools = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'replace_file', 'delete', 'delete_file',
  'remove', 'rm', 'mv', 'move', 'mkdir',
]);
const powerShells = new Set(['powershell', 'pwsh']);
const shells = new Set([...powerShells, 'bash', 'sh', 'shell', 'zsh', 'exec', 'exec_command', 'run_command']);
const nonReadCommands = new Set([
  ':', 'echo', 'printf', 'tee', 'ls', 'll', 'la', 'dir', 'rm', 'rmdir', 'mv', 'cp', 'touch', 'stat',
  'mkdir', 'chmod', 'chown', 'ln', 'test', '[', '[[', 'true', 'false', 'cd', 'pwd', 'export',
  'unset', 'basename', 'dirname', 'realpath', 'readlink', 'find', 'git',
]);
const optionValues = {
  head: ['-n', '-c', '--lines', '--bytes'],
  tail: ['-n', '-c', '--lines', '--bytes'],
  cut: ['-d', '-f', '-b', '-c', '--delimiter', '--fields', '--bytes', '--characters'],
  grep: ['-A', '-B', '-C', '-m', '--include', '--exclude'],
  rg: ['-A', '-B', '-C', '-m', '-g', '--glob', '-t', '--type'],
  awk: ['-F', '-v'],
  jq: ['-L'],
};

// Take only input operands. A grep pattern, sed program or output destination may itself name an archive.
function inputs([command, ...args]) {
  if (!command) return [];
  const tool = basename(command);
  if (nonReadCommands.has(tool) || tool.includes('=')) return [];
  const takesProgram = ['grep', 'rg', 'sed', 'awk', 'jq'].includes(tool);
  let needsProgram = takesProgram;
  let options = true;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') {
      options = false;
    } else if (options && arg.startsWith('-') && arg !== '-') {
      if (tool === 'sed' && (/^-[^-]*i/.test(arg) || arg.startsWith('--in-place'))) return [];
      if (tool === 'rg' && (arg === '--files' || arg === '--type-list')) return [];
      if (takesProgram && /^(-[ef]|--(regexp|expression|file)(=|$))/.test(arg)) {
        if (/^(-[ef]|--(regexp|expression|file))$/.test(arg)) i++;
        needsProgram = false;
      } else if (tool === 'jq' && ['--arg', '--argjson'].includes(arg)) i += 2;
      else if (Object.hasOwn(optionValues, tool) && optionValues[tool].includes(arg)) i++;
      else if (!takesProgram && arg.includes('=')) files.push(arg.slice(arg.indexOf('=') + 1));
    } else if (needsProgram) needsProgram = false;
    else files.push(arg);
  }
  return files;
}

function commandArgs(words) {
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
  let start = 0;
  while (start < words.length) {
    while (assignment.test(words[start])) start++;
    const name = words[start] ? basename(words[start]) : '';
    if (name === 'env') {
      start++;
      while (words[start] && words[start].startsWith('-')) start++;
      continue;
    }
    if (name === 'command') {
      start++;
      while (words[start] && words[start].startsWith('-')) {
        if (words[start] === '--') { start++; break; }
        start++;
      }
      continue;
    }
    break;
  }
  return words.slice(start);
}

// A heredoc belongs to the command that declares it, even in a pipeline.
function heredoc(command, start, delimiter, stripTabs) {
  let line = start;
  while (line < command.length) {
    const newline = command.indexOf('\n', line);
    const end = newline < 0 ? command.length : newline;
    const text = command.slice(line, end);
    if ((stripTabs ? text.replace(/^\t+/, '') : text) === delimiter)
      return { body: command.slice(start, line), end };
    line = end + 1;
  }
  return { body: command.slice(start), end: command.length };
}

// Tokenize literal commands only. Quoted operators stay in their word. Never evaluate shell input.
function powerShellInputs([command, ...args]) {
  if (!/^(?:Get-Content|gc|cat)$/i.test(command)) return [];
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    if (/^-(?:Path|LiteralPath)$/i.test(arg)) arg = args[++i];
    else if (/^-(?:Raw|Force|Wait|AsByteStream)$/i.test(arg)) continue;
    else if (/^-(?:Encoding|TotalCount|First|Head|Last|Tail|ReadCount|Delimiter|Filter|Include|Exclude|ErrorAction)$/i.test(arg)) {
      i++;
      continue;
    } else if (arg.startsWith('-')) return [];
    if (arg && !/[*?]/.test(arg)) paths.push(arg);
  }
  return paths;
}

function shellInputs(command, powershell) {
  const files = [];
  let args = [];
  let redirected;
  let heredocEnd = -1;
  let word;
  let quotedWord = false;
  let dynamic = false;
  let quote = '';
  let redirect = '';
  let i = 0;
  const finishWord = () => {
    if (word !== undefined && (redirect === '<<' || redirect === '<<-')) {
      const start = (heredocEnd >= 0 ? heredocEnd : command.indexOf('\n', i)) + 1;
      if (start > 0) {
        const doc = heredoc(command, start, word, redirect === '<<-');
        redirected = doc.body;
        heredocEnd = doc.end;
      }
    }
    // Keep dynamic operands in their argument slot so option values cannot
    // shift into path positions. Single-quoted PowerShell text is literal.
    if (word !== undefined && !redirect) args.push(dynamic ? '' : word);
    if (word !== undefined && redirect === '<') redirected = word;
    if (word !== undefined) redirect = '';
    word = undefined;
    quotedWord = false;
    dynamic = false;
  };
  let skip = false;
  let success;
  const finishCommand = (operator) => {
    finishWord();
    if (operator === '\n' && heredocEnd >= 0) {
      i = heredocEnd;
      heredocEnd = -1;
    }
    if (redirected) args.push('--', redirected);
    if (!skip) {
      const resolved = powershell ? args : commandArgs(args);
      files.push(...(powershell ? powerShellInputs(resolved) : inputs(resolved)));
      success = resolved[0] === 'false' ? false : ['true', ':', 'echo'].includes(resolved[0]) ? true : undefined;
    }
    skip = (operator === '&&' && success === false) || (operator === '||' && success === true);
    args = [];
    redirected = undefined;
    redirect = '';
  };
  for (; i <= command.length; i++) {
    const c = command[i] ?? '\n';
    if (powershell && quote !== "'" && (c === '$' || c === '`')) dynamic = true;
    if (!powershell && c === '\\' && quote !== "'") {
      const next = command[i + 1];
      // Double quotes only escape shell-special characters. Unquoted words preserve `\` as a
      // Windows path separator before ordinary path characters (drive-letter, relative, rooted,
      // and UNC paths) while keeping POSIX escapes (`\cat`, `\&`, `\ `, `\\`) intact.
      const isUncLead = !word && next === '\\' && /[\p{L}\p{N}_.-]/u.test(command[i + 2] ?? '');
      const isPathChar = Boolean(next && /[\p{L}\p{N}_.-]/u.test(next));
      const separator = quote === '"'
        ? Boolean(next && !'"\\$`\n'.includes(next))
        : Boolean(
            isUncLead ||
            (isPathChar && (word ? true : /^\\[^\s"';&|<>]*\\/.test(command.slice(i)))),
          );
      if (separator) {
        word = (word ?? '') + c;
        continue;
      }
      if (++i >= command.length) return files;
      if (command[i] !== '\n') {
        quotedWord = true;
        word = (word ?? '') + command[i];
      }
    } else if (quote) {
      if (powershell && quote === "'" && c === "'" && command[i + 1] === "'") {
        word += "'";
        i++;
      } else if (c === quote) quote = '';
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      quotedWord = true;
      word ??= '';
    } else if (c === '#' && word === undefined) {
      while (i < command.length && command[i] !== '\n') i++;
      finishCommand('\n');
    } else if (c === '&' && command[i + 1] === '>') {
      finishWord();
      redirect = '>';
      i += command[i + 2] === '>' ? 2 : 1;
    } else if (c === '>' || c === '<') {
      // An adjacent descriptor belongs to the redirection, not the command's operands.
      if (!quotedWord && word && /^\d+$/.test(word)) word = undefined;
      finishWord();
      if (c === '<' && command[i + 1] === '<') {
        redirect = command[i + 2] === '<' ? '<<<' : command[i + 2] === '-' ? '<<-' : '<<';
        i += redirect.length - 1;
      } else if (command[i + 1] === '&') {
        redirect = c + '&';
        i++;
      } else redirect = c;
    } else if (';&|\n'.includes(c)) {
      const double = (c === '&' || c === '|') && command[i + 1] === c;
      finishCommand(double ? c + c : c);
      if (double) i++;
    } else if (/\s/.test(c)) finishWord();
    else word = (word ?? '') + c;
  }
  return files;
}

const directReads = new Set(['read', 'read_file', 'read_lines', 'view', 'view_file', 'grep', 'rg', 'search']);
export function isDirectRead(tool) {
  return directReads.has(tool);
}

export function readTargets(tool, raw, root, files) {
  let args;
  try {
    args = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!args || typeof args !== 'object') return [];
  if (tool === 'penro_context') return args.action === 'read' ? ['history.txt'] : [];
  if (nonReadTools.has(tool) || (tool === 'str_replace_editor' && args.command !== 'view')) return [];
  // Live Compact tools report verified reads directly, including errors.
  if (tool === 'live_compact_context' || tool === 'live_compact_recall') return [];

  const paths = [];
  if (shells.has(tool)) {
    const command = args.command ?? args.cmd;
    if (typeof command !== 'string') return [];
    paths.push(...shellInputs(command, powerShells.has(tool)));
  } else {
    // Custom tools may nest paths or use their own argument names.
    for (const [key, value] of Object.entries(args)) {
      if (['search', 'grep', 'rg'].includes(tool) && ['query', 'pattern', 'regexp'].includes(key)) continue;
      if (!files || !isDirectRead(tool) || ['path', 'file', 'file_path', 'paths', 'files', 'filename'].includes(key))
        paths.push(value);
    }
  }

  const normRoot = root ? posix.normalize(toPosix(root)).replace(/\/$/, '') : undefined;
  const ownSession = normRoot ? posix.basename(normRoot) : undefined;
  const targets = [];
  for (const path of paths) {
    if (path && typeof path === 'object') {
      for (const value of Object.values(path)) paths.push(value);
      continue;
    }
    if (typeof path !== 'string' || !path) continue;
    const normalized = posix.normalize(toPosix(path).replace(/^@/, ''));
    if (normRoot && normalized.startsWith(normRoot + '/')) {
      const name = normalized.slice(normRoot.length + 1);
      if (/^[a-f0-9]{32}\.txt$/.test(name)) {
        targets.push(name);
        continue;
      }
    }
    if (files && !/(?:^|\/)(?:\.penro|tool-out)\//.test(normalized) &&
        (isDirectRead(tool) || shells.has(tool) || /[\\/]|\.\w+$/.test(path))) files.add(normalized);
    for (const rawToken of path.split(/[\s"'\x60()[\]{},;=<>|&]+/)) {
      const token = toPosix(rawToken);
      if (!token.includes('.penro/') && !token.includes('tool-out/') && (!normRoot || !token.includes(normRoot))) continue;
      let full = posix.normalize(token.replace(/^@/, ''));
      if (normRoot && full.startsWith(normRoot + '/')) full = '.penro/' + full.slice(normRoot.length + 1);
      let offload = null;
      if (normRoot) {
        offload = full.match(/^(?:\.penro\/)?(tool-out\/[^/]+)$/);
        if (!offload && ownSession) {
          const prefix = `.penro/${ownSession}/`;
          if (full.startsWith(prefix)) offload = full.slice(prefix.length).match(/^(tool-out\/[^/]+)$/);
        }
      } else {
        offload = full.match(/(?:^|\/)(tool-out\/[^/]+)$/);
      }
      const archive = full.match(/(?:^|\/)\.penro\/(?:[^/]+\/)?(history\.txt|catalog(?:\/.*)?)$/);
      if (offload) targets.push(offload[1]);
      else if (archive) targets.push(archive[1]);
    }
  }
  return targets;
}
