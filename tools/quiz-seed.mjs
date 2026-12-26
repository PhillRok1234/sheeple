// private/quiz.txt -> SQL für das Wochenquiz "Not That One". Ohne Argument als Script: liest private/quiz.txt, schreibt SQL nach stdout.
// Die Fragen mit Lösungen liegen NUR lokal in private/ (gitignored): das Repo ist öffentlich.
// Format: siehe Kopf von private/quiz.txt. Nie Fragen einer laufenden Ausgabe umsortieren oder löschen: n ist die Position.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const lit = s => s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`;
const OBVIOUS = "That's one of the obvious ones.";

export function parseQuiz(text) {
  const eds = [];
  let q = null;
  const groups = s => s.split(';').map(g => g.split(',').map(x => x.trim()).filter(Boolean)).filter(g => g.length);
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('@')) { const [ed, date, end] = line.slice(1).trim().split(/\s+/); eds.push({ ed: +ed, date, end, qs: [] }); q = null; continue; }
    if (!eds.length) throw new Error(`line before first "@": ${line}`);
    if (line.startsWith('?')) { q = { text: line.slice(1).trim(), topic: null, asof: null, open: false, hints: [], groups: [], wrong: [] }; eds.at(-1).qs.push(q); continue; }
    if (!q) throw new Error(`line before first "?": ${line}`);
    const m = line.match(/^(topic|asof|open|hint):\s*(.*)$/);
    if (m) { const [, k, v] = m; if (k === 'hint') q.hints.push(v); else if (k === 'open') q.open = /^y/i.test(v); else q[k] = v; continue; }
    if (line.startsWith('=')) { q.groups.push(...groups(line.slice(1))); continue; }
    if (line.startsWith('!') || line.startsWith('x')) {
      const [list, reason] = line.slice(1).split('::');
      q.wrong.push({ kind: line[0] === '!' ? 'excluded' : 'wrong', reason: (reason ?? '').trim() || (line[0] === '!' ? OBVIOUS : 'Not this one.'), names: groups(list).flat() });
      continue;
    }
    throw new Error(`unknown line: ${line}`);
  }
  for (const e of eds) {
    if (!/^\d{4}-\d\d-\d\d$/.test(e.date ?? '')) throw new Error(`edition ${e.ed}: bad date`);
    if (e.qs.length > 20) throw new Error(`edition ${e.ed}: more than 20 questions`);
    for (const q of e.qs) {
      if (q.hints.length !== 4) throw new Error(`needs exactly 4 hints: ${q.text}`);
      if (q.groups.length < 5) throw new Error(`needs at least 5 answers: ${q.text}`);
    }
  }
  return eds;
}

export function quizSql(text) {
  const eds = parseQuiz(text).sort((a, b) => a.date.localeCompare(b.date));
  const at = d => `(${lit(d)}::timestamp at time zone 'Europe/Berlin')`;
  const out = ['begin;'];
  eds.forEach((e, i) => {
    const ends = e.end ? at(e.end) : eds[i + 1] ? at(eds[i + 1].date) : `${at(e.date)} + interval '7 days'`;
    out.push(`insert into herd.quiz_editions(ed, starts, ends) values (${e.ed}, ${at(e.date)}, ${ends}) on conflict (ed) do update set starts = excluded.starts, ends = excluded.ends;`,
      `delete from herd.quiz_questions where ed = ${e.ed}; delete from herd.quiz_answers where ed = ${e.ed}; delete from herd.quiz_wrong where ed = ${e.ed};`);
    e.qs.forEach((q, j) => {
      const n = j + 1;
      out.push(`insert into herd.quiz_questions(ed, n, text, topic, asof, open, hints) values (${e.ed}, ${n}, ${lit(q.text)}, ${lit(q.topic)}, ${lit(q.asof)}, ${q.open}, array[${q.hints.map(lit).join(',')}]::text[]);`);
      out.push(`insert into herd.quiz_answers(ed, n, grp, key, label) select ${e.ed}, ${n}, g, herd.key(name), label from (values ${q.groups.flatMap((g, gi) => g.map(name => `(${gi}, ${lit(name)}, ${lit(g[0])})`)).join(',')}) v(g, name, label) where herd.key(name) <> '' on conflict do nothing;`);
      const w = q.wrong.flatMap(x => x.names.map(name => `(${lit(name)}, ${lit(x.kind)}, ${lit(x.reason)})`));
      if (w.length) out.push(`insert into herd.quiz_wrong(ed, n, key, label, kind, reason) select ${e.ed}, ${n}, herd.key(name), name, kind, reason from (values ${w.join(',')}) v(name, kind, reason) where herd.key(name) <> '' on conflict do nothing;`);
    });
  });
  out.push('commit;');
  return out.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(quizSql(readFileSync(new URL('../private/quiz.txt', import.meta.url), 'utf8')));
