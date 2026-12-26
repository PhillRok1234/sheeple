import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../tools/db.mjs';
import { quizSql } from '../tools/quiz-seed.mjs';

const db = await openDb({ start: '2026-12-15' });
const one = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];

const FIXTURE = `
@ 900 2030-03-04
? Name a Verdi opera, but not Aida, La traviata, Rigoletto or Nabucco.
topic: Music
open: no
hint: There are close to 30 of them.
hint: Think Shakespeare.
hint: A fat knight and a jealous general.
hint: F...
= Otello, Othello; Falstaff; Macbeth; Don Carlos, Don Carlo; Il trovatore, Trovatore, The troubadour; Un ballo in maschera, A masked ball
! Aida; La traviata, Traviata; Rigoletto; Nabucco :: That's one of the obvious ones.
x Tosca; Madama Butterfly, Butterfly :: That's Puccini.
? Name a Disney film with an animal lead, but not Bambi or Dumbo.
topic: Film
asof: 2026
open: yes
hint: Dozens.
hint: The 90s.
hint: A lion cub.
hint: The L... K...
= The Lion King, König der Löwen, Der König der Löwen; Zootopia, Zoomania; Robin Hood; The Jungle Book, Das Dschungelbuch, Jungle Book; Lady and the Tramp, Susi und Strolch
! Bambi; Dumbo :: That's one of the obvious ones.
@ 901 2030-03-11
? Name a singer known by one name, but not Madonna.
topic: Music
open: yes
hint: Many.
hint: Pop.
hint: Halo.
hint: B...
= Beyoncé, Beyonce; Rihanna; Adele; Shakira; Prince
! Madonna :: That's one of the obvious ones.
`;
await db.exec(quizSql(FIXTURE));

test('quiz seed parses edition and question', async () => {
  assert.equal(await one('select count(*)::int from herd.quiz_questions where ed = 900'), 2);
  assert.equal(await one('select min(cardinality(hints))::int from herd.quiz_questions where ed = 900'), 4);
  assert.equal(await one('select count(distinct grp)::int from herd.quiz_answers where ed = 900 and n = 1'), 6);
  assert.equal(await one(`select label from herd.quiz_answers where ed = 900 and n = 2 and key = herd.key('Zoomania')`), 'Zootopia');
  assert.equal(await one(`select reason from herd.quiz_wrong where ed = 900 and n = 1 and key = herd.key('Butterfly')`), "That's Puccini.");
  assert.ok(await one(`select (select ends from herd.quiz_editions where ed = 900) = (select starts from herd.quiz_editions where ed = 901)`));
  assert.equal(await one(`select to_char(starts at time zone 'Europe/Berlin', 'YYYY-MM-DD HH24:MI') from herd.quiz_editions where ed = 900`), '2030-03-04 00:00');
});

test('quiz seed takes an explicit end date', async () => {
  const sql = quizSql(FIXTURE.replace('@ 901 2030-03-11', '@ 901 2030-03-11 2030-03-25'));
  assert.match(sql, /'2030-03-25'::timestamp at time zone 'Europe\/Berlin'/);
});

test('quiz seed rejects broken questions', () => {
  assert.throws(() => quizSql(FIXTURE.replace('hint: F...\n', '')), /4 hints.*Verdi/);
  assert.throws(() => quizSql(FIXTURE.replace('= Beyoncé, Beyonce; Rihanna; Adele; Shakira; Prince', '= Adele')), /5 answers.*one name/);
});

// ---- Spielregeln ----
let n = 0;
const uuid = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`;
const at = iso => db.query(`select set_config('herd.now', $1, false)`, [iso]);
const qstate = p => one('select public.herd_quiz_state($1)', [p]);
const guess = (p, n, t, ed = 900) => one('select public.herd_quiz_guess($1,$2,$3,$4)', [p, ed, n, t]);
const hint = (p, n, ed = 900) => one('select public.herd_quiz_hint($1,$2,$3)', [p, ed, n]);
const reveal = (p, n, ed = 900) => one('select public.herd_quiz_reveal($1,$2,$3)', [p, ed, n]);
const fresh = async () => { await db.exec('truncate herd.quiz_progress, herd.quiz_guesses, herd.quiz_limits'); await at('2030-03-05T10:00:00Z'); };

test('state hides answers until solved', async () => {
  await fresh();
  const p = uuid(), s = await qstate(p);
  assert.equal(s.ed, 900);
  assert.equal(s.questions.length, 2);
  assert.deepEqual(s.questions[0].hints, []);
  for (const w of ['Falstaff', 'Otello', 'Tosca', 'Puccini', 'Zootopia']) assert.ok(!JSON.stringify(s).includes(w), w);
  await guess(p, 1, 'Falstaff');
  const t = await qstate(p);
  assert.ok(t.questions[0].answers.includes('Falstaff'));
  assert.ok(!JSON.stringify(t.questions[1]).includes('Zootopia'));
});

test('points by hints', async () => {
  await fresh();
  const a = uuid(), b = uuid();
  assert.equal((await guess(a, 1, 'Macbeth')).points, 5);
  await hint(a, 2); await hint(a, 2);
  assert.equal((await guess(a, 2, 'Robin Hood')).points, 3);
  assert.equal((await qstate(a)).total, 8);
  for (let i = 0; i < 4; i++) await hint(b, 1);
  assert.equal((await guess(b, 1, 'Otello')).points, 1);
  const r = await reveal(b, 2);
  assert.ok(r.answers.includes('The Lion King'));
  const s = await qstate(b);
  assert.equal(s.questions[1].status, 2); assert.equal(s.questions[1].points, 0); assert.equal(s.total, 1);
});

test('normalised and aliases', async () => {
  await fresh();
  assert.equal((await guess(uuid(), 2, 'the lion king')).label, 'The Lion King');
  assert.equal((await guess(uuid(), 2, 'König der Löwen')).outcome, 'correct');
  assert.equal((await guess(uuid(), 1, 'DON CARLO!')).label, 'Don Carlos');
  assert.equal((await guess(uuid(), 1, 'falstaf')).label, 'Falstaff');
  await at('2030-03-12T10:00:00Z');
  assert.equal((await guess(uuid(), 1, 'beyonce', 901)).label, 'Beyoncé');
});

test('excluded beats typo', async () => {
  await fresh();
  const r = await guess(uuid(), 1, 'Rigolleto');
  assert.equal(r.outcome, 'excluded'); assert.equal(r.reason, "That's one of the obvious ones.");
  assert.equal((await guess(uuid(), 1, 'la traviata')).outcome, 'excluded');
});

test('wrong with reason and unknown', async () => {
  await fresh();
  const r = await guess(uuid(), 1, 'Tosca');
  assert.equal(r.outcome, 'wrong'); assert.equal(r.reason, "That's Puccini.");
  assert.equal((await guess(uuid(), 1, 'Carmen')).outcome, 'unknown');
  assert.equal((await guess(uuid(), 1, '   ')).outcome, 'unknown');
});

test('repeat is stable', async () => {
  await fresh();
  const p = uuid();
  await guess(p, 1, 'Falstaff');
  const r = await guess(p, 1, 'Macbeth');
  assert.equal(r.outcome, 'correct'); assert.equal(r.label, 'Falstaff'); assert.equal(r.points, 5);
  assert.equal(await one(`select coalesce(sum(c), 0)::int from herd.quiz_guesses where ed = 900 and n = 1`), 1);
  await guess(p, 2, 'Carmen'); await guess(p, 2, 'Carmen');
  assert.equal(await one(`select c from herd.quiz_guesses where ed = 900 and n = 2 and key = herd.key('Carmen')`), 1);
});

test('hint and reveal after solve change nothing', async () => {
  await fresh();
  const p = uuid();
  await guess(p, 1, 'Falstaff');
  assert.deepEqual((await hint(p, 1)).hints, []);
  await reveal(p, 1);
  const s = await qstate(p);
  assert.equal(s.questions[0].status, 1); assert.equal(s.questions[0].points, 5);
  const q = uuid();
  for (let i = 0; i < 6; i++) await hint(q, 2);
  assert.equal((await hint(q, 2)).hints.length, 4);
  assert.equal((await guess(q, 2, 'Robin Hood')).points, 1);
});

test('edition over', async () => {
  await fresh();
  const p = uuid();
  await qstate(p);
  await at('2030-03-10T23:01:00Z');
  await assert.rejects(guess(p, 1, 'Falstaff'), /edition-over/);
  assert.equal((await qstate(p)).ed, 901);
  await at('2030-04-01T10:00:00Z');
  const s = await qstate(p);
  assert.equal(s.ed, null);
  await assert.rejects(guess(p, 1, 'Adele', 901), /edition-over/);
  await assert.rejects(guess(p, 7, 'x', 901), /edition-over/);
});

test('bad question', async () => {
  await fresh();
  await assert.rejects(guess(uuid(), 7, 'x'), /bad-question/);
});

test('solved pct', async () => {
  await fresh();
  const ps = [uuid(), uuid(), uuid(), uuid()];
  await guess(ps[0], 1, 'Falstaff');
  await guess(ps[1], 1, 'Carmen'); await hint(ps[2], 1); await reveal(ps[3], 1);
  assert.equal((await qstate(ps[0])).questions[0].solved_pct, 25);
});

test('reveal is limited per connection', async () => {
  await fresh();
  await db.query(`select set_config('request.headers', $1, false)`, [JSON.stringify({ 'cf-connecting-ip': '203.0.113.7' })]);
  await db.query('update herd.config set quiz_reveal_hourly = 2');
  try {
    await reveal(uuid(), 1); await reveal(uuid(), 1);
    await assert.rejects(reveal(uuid(), 1), /slow-down/);
  } finally {
    await db.query('update herd.config set quiz_reveal_hourly = 40');
    await db.query(`select set_config('request.headers', '', false)`);
  }
});

test('long input is capped', async () => {
  await fresh();
  const p = uuid();
  await guess(p, 2, 'x'.repeat(5000));
  assert.ok(await one(`select max(length(key)) <= 60 and max(length(label)) <= 60 from herd.quiz_guesses where ed = 900 and n = 2`));
  for (let i = 0; i < 70; i++) await guess(p, 2, 'nope' + i);
  assert.ok(await one(`select cardinality(tried) <= 50 from herd.quiz_progress where player = $1 and n = 2`, [p]));
});

test('guesses are limited per connection', async () => {
  await fresh();
  await db.query(`select set_config('request.headers', $1, false)`, [JSON.stringify({ 'cf-connecting-ip': '203.0.113.9' })]);
  await db.query('update herd.config set quiz_guess_hourly = 2');
  try {
    await guess(uuid(), 2, 'a'); await guess(uuid(), 2, 'b');
    await assert.rejects(guess(uuid(), 2, 'c'), /slow-down/);
  } finally {
    await db.query('update herd.config set quiz_guess_hourly = 600');
    await db.query(`select set_config('request.headers', '', false)`);
  }
});

test('top wrong answers view', async () => {
  await fresh();
  await guess(uuid(), 2, 'Carmen'); await guess(uuid(), 2, 'carmen'); await guess(uuid(), 2, 'Bambi'); await guess(uuid(), 1, 'falstaf'); await guess(uuid(), 1, 'Rigolleto');
  const r = (await db.query(`select label, c, outcome from herd.quiz_top_wrong where ed = 900 and n = 2 order by c desc`)).rows;
  assert.equal(r[0].c, 2); assert.equal(r[0].outcome, 'unknown');
  assert.equal(r.find(x => x.label === 'Bambi').outcome, 'excluded');
  const q1 = (await db.query(`select label, outcome from herd.quiz_top_wrong where ed = 900 and n = 1`)).rows;
  assert.deepEqual(q1, [{ label: 'Rigoletto', outcome: 'excluded' }]);
});
