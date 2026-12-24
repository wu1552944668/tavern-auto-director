import type { TavernHelperScriptButton } from './types.js';

export function normalizeScriptButtons(value: unknown): TavernHelperScriptButton[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const name = String(entry.name ?? '');
    return name ? [{ name, visible: entry.visible !== false }] : [];
  });
}

/** Imported cards, presets and older saved scripts share a single iframe namespace. */
export function withHelperScriptIds<T extends { id?: string }>(scripts: T[]): Array<T & { id: string }> {
  const reserved = new Set(scripts.map((script) => script.id));
  const used = new Set<string>();
  return scripts.map((script, index) => {
    const base = script.id || `script-${index}`;
    let id = base;
    let suffix = 2;
    while (used.has(id) || (id !== script.id && reserved.has(id))) id = `${base}#${suffix++}`;
    used.add(id);
    return { ...script, id };
  });
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'yield',
  'await',
  'else',
  'do',
]);

/**
 * Heals accidental raw unescaped line breaks (`\r` / `\n`) inside single-line JS RegExp literals
 * (`/...\n.../flags`) and single/double-quoted string literals (`'...\n...'` / `"...\n..."`),
 * a common authoring defect in hand-edited JSON character cards where `\n` in JSON was decoded into
 * a literal LF byte (`0x0A`) instead of `\\n` (throwing `Invalid regular expression: missing /`).
 * Valid JS template literals (`` `...` ``), comments, `\` line continuations, and multiline division (`a /\n b`) remain untouched.
 */
export function healRawNewlinesInJsLiterals(source: string): string {
  if (!source || (!source.includes('\n') && !source.includes('\r'))) return source;

  let out = '';
  let i = 0;
  const n = source.length;
  let canStartRegex = true;
  const templateExprBraceDepth: number[] = [];

  const consumeTemplateLiteralSegment = (startAfterBacktick: number): number => {
    let k = startAfterBacktick;
    while (k < n) {
      const ch = source[k];
      if (ch === '\\') {
        out += source.slice(k, Math.min(n, k + 2));
        k += 2;
        continue;
      }
      if (ch === '`') {
        out += '`';
        canStartRegex = false;
        return k + 1;
      }
      if (ch === '$' && source[k + 1] === '{') {
        out += '${';
        templateExprBraceDepth.push(0);
        canStartRegex = true;
        return k + 2;
      }
      out += ch;
      k += 1;
    }
    return k;
  };

  while (i < n) {
    const ch = source[i];

    if (templateExprBraceDepth.length > 0) {
      const top = templateExprBraceDepth.length - 1;
      if (ch === '{') {
        templateExprBraceDepth[top] += 1;
        out += ch;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (templateExprBraceDepth[top] === 0) {
          templateExprBraceDepth.pop();
          out += '}';
          i = consumeTemplateLiteralSegment(i + 1);
          continue;
        }
        templateExprBraceDepth[top] -= 1;
        out += ch;
        canStartRegex = false;
        i += 1;
        continue;
      }
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl < 0) {
        out += source.slice(i);
        break;
      }
      out += source.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) {
        out += source.slice(i);
        break;
      }
      out += source.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    if (ch === '`') {
      out += '`';
      i = consumeTemplateLiteralSegment(i + 1);
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      let k = i + 1;
      let seg = quote;
      while (k < n) {
        const c = source[k];
        if (c === '\\') {
          if (source[k + 1] === '\r' && source[k + 2] === '\n') {
            seg += '\\\r\n';
            k += 3;
          } else {
            seg += source.slice(k, Math.min(n, k + 2));
            k += 2;
          }
          continue;
        }
        if (c === quote) {
          seg += quote;
          k += 1;
          break;
        }
        if (c === '\r' || c === '\n') {
          const nextIdx = c === '\r' && source[k + 1] === '\n' ? k + 2 : k + 1;
          seg += '\\n';
          k = nextIdx;
          continue;
        }
        seg += c;
        k += 1;
      }
      out += seg;
      i = k;
      canStartRegex = false;
      continue;
    }

    if (ch === '/' && canStartRegex) {
      let k = i + 1;
      let inCharClass = false;
      let rawNewlines = 0;
      let body = '';
      let closedAt = -1;
      let flags = '';

      while (k < n && k - i <= 500) {
        const c = source[k];
        if (c === '\\') {
          if (source[k + 1] === '\r' || source[k + 1] === '\n') {
            const step = source[k + 1] === '\r' && source[k + 2] === '\n' ? 3 : 2;
            body += '\\n';
            rawNewlines += 1;
            k += step;
          } else {
            body += source.slice(k, Math.min(n, k + 2));
            k += 2;
          }
          continue;
        }
        if (c === '[' && !inCharClass) {
          inCharClass = true;
          body += c;
          k += 1;
          continue;
        }
        if (c === ']' && inCharClass) {
          inCharClass = false;
          body += c;
          k += 1;
          continue;
        }
        if (c === '/' && !inCharClass) {
          let fEnd = k + 1;
          while (fEnd < n && /[dgimsuvy]/.test(source[fEnd])) fEnd += 1;
          flags = source.slice(k + 1, fEnd);
          closedAt = fEnd;
          break;
        }
        if (c === '\r' || c === '\n') {
          rawNewlines += 1;
          if (rawNewlines > 3) break;
          const step = c === '\r' && source[k + 1] === '\n' ? 2 : 1;
          body += '\\n';
          k += step;
          continue;
        }
        body += c;
        k += 1;
      }

      if (closedAt > i + 1 && body.length > 0) {
        out += rawNewlines === 0 ? source.slice(i, closedAt) : `/${body}/${flags}`;
        i = closedAt;
        canStartRegex = false;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let k = i + 1;
      while (k < n && /[A-Za-z0-9_$]/.test(source[k])) k += 1;
      const word = source.slice(i, k);
      const prevTrimmed = out.trimEnd();
      const afterDot = prevTrimmed.endsWith('.');
      out += word;
      canStartRegex = !afterDot && REGEX_PRECEDING_KEYWORDS.has(word);
      i = k;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let k = i + 1;
      while (k < n && /[0-9a-fA-FxXoObB_.]/.test(source[k])) k += 1;
      out += source.slice(i, k);
      canStartRegex = false;
      i = k;
      continue;
    }

    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      out += source.slice(i, i + 2);
      canStartRegex = false;
      i += 2;
      continue;
    }

    out += ch;
    if (ch === ')' || ch === ']') {
      canStartRegex = false;
    } else {
      canStartRegex = '({[;,=:?!&|~^+-*%<>'.includes(ch);
    }
    i += 1;
  }

  return out;
}
