-- Wochenquiz "Not That One": 20 Fragen je Ausgabe, Ausgaben wechseln montags 00:00 Berlin.
-- Eigene Tabellen mit Präfix quiz_, die Tagesfrage bleibt unberührt. Erreichbar nur über public.herd_quiz_*.
create table if not exists herd.quiz_editions(ed int primary key, starts timestamptz not null, ends timestamptz not null);
create table if not exists herd.quiz_questions(ed int, n int check (n between 1 and 20), text text not null, topic text, asof text, open boolean not null default false,
  hints text[] not null, primary key(ed, n));
create table if not exists herd.quiz_answers(ed int, n int, grp int not null, key text, label text not null, primary key(ed, n, key));
create table if not exists herd.quiz_wrong(ed int, n int, key text, label text not null, kind text not null check (kind in ('excluded', 'wrong')), reason text not null, primary key(ed, n, key));
create table if not exists herd.quiz_progress(player uuid, ed int, n int, hints int not null default 0, status smallint not null default 0,
  answer text, points int, tried text[] not null default '{}', at timestamptz not null default now(), primary key(player, ed, n));
-- status: 0 offen, 1 gelöst, 2 aufgelöst
create table if not exists herd.quiz_guesses(ed int, n int, key text, label text not null, c int not null, primary key(ed, n, key));
alter table herd.quiz_guesses add column if not exists outcome text;
create table if not exists herd.quiz_limits(ip text, hour timestamptz, kind text, c int not null, primary key(ip, hour, kind));
-- wie bei Supabase eingespielt: RLS an, Zugriff nur über die security-definer-Funktionen
alter table herd.quiz_editions enable row level security; alter table herd.quiz_questions enable row level security; alter table herd.quiz_answers enable row level security;
alter table herd.quiz_wrong enable row level security; alter table herd.quiz_progress enable row level security; alter table herd.quiz_guesses enable row level security;
alter table herd.quiz_limits enable row level security;
alter table herd.config add column if not exists quiz_reveal_hourly int not null default 40;
alter table herd.config add column if not exists quiz_guess_hourly int not null default 600;

create or replace function herd.quiz_current() returns int language sql stable set search_path = herd as
$$ select ed from herd.quiz_editions where starts <= herd.now() and herd.now() < ends order by starts desc limit 1 $$;

-- Antwort einordnen: richtig, gesperrt, typischer Fehlgriff oder unbekannt. Tippfehler mit den Schwellen von herd.fuzzy.
create or replace function herd.quiz_match(p_ed int, p_n int, txt text, out kind text, out label text, out reason text)
language plpgsql stable set search_path = herd, extensions, pg_catalog as $$
declare k text := herd.key(txt); mx int; best jsonb; hit jsonb;
begin
  kind := 'unknown';
  if k = '' then return; end if;
  select a.label into label from herd.quiz_answers a where a.ed = p_ed and a.n = p_n and a.key = k;
  if found then kind := 'correct'; return; end if;
  select w.kind, w.label, w.reason into kind, label, reason from herd.quiz_wrong w where w.ed = p_ed and w.n = p_n and w.key = k;
  if found then return; end if;
  kind := 'unknown';
  if length(k) < 5 then return; end if;
  mx := case when length(k) >= 9 then 2 else 1 end;
  with c as (
      select 'correct' kind, a.label, null::text reason, a.key from herd.quiz_answers a where a.ed = p_ed and a.n = p_n
      union all select w.kind, w.label, w.reason, w.key from herd.quiz_wrong w where w.ed = p_ed and w.n = p_n),
    d as (select c.*, extensions.levenshtein(k, c.key) dist from c
      where length(c.key) >= 4 and left(c.key, 1) = left(k, 1) and abs(length(c.key) - length(k)) <= mx)
  select coalesce(jsonb_agg(jsonb_build_object('kind', d.kind, 'label', d.label, 'reason', d.reason)), '[]') into best
    from d where dist <= mx and dist = (select min(dist) from d);
  select x into hit from jsonb_array_elements(best) x where x->>'kind' <> 'correct' order by x->>'kind' limit 1;
  if hit is not null then kind := hit->>'kind'; label := hit->>'label'; reason := hit->>'reason'; return; end if;
  if (select count(distinct x->>'label') from jsonb_array_elements(best) x) = 1 then kind := 'correct'; label := best->0->>'label'; end if;
end $$;

create or replace function herd.quiz_answers_of(p_ed int, p_n int) returns jsonb language sql stable set search_path = herd as $$
  select coalesce(jsonb_agg(label order by grp), '[]') from (select distinct on (grp) grp, label from herd.quiz_answers where ed = p_ed and n = p_n order by grp) x
$$;

create or replace function herd.quiz_pct(p_ed int, p_n int) returns int language sql stable set search_path = herd as $$
  select coalesce(round(100.0 * count(*) filter (where status = 1) / nullif(count(*), 0))::int, 0) from herd.quiz_progress where ed = p_ed and n = p_n
$$;

-- Prüft Ausgabe und Frage, legt den Spielstand an und sperrt ihn
create or replace function herd.quiz_row(p uuid, p_ed int, p_n int) returns herd.quiz_progress language plpgsql set search_path = herd as $$
declare r quiz_progress;
begin
  if p is null then raise exception 'no-player'; end if;
  if p_ed is distinct from quiz_current() then raise exception 'edition-over'; end if;
  if not exists (select 1 from quiz_questions where ed = p_ed and n = p_n) then raise exception 'bad-question'; end if;
  insert into quiz_progress(player, ed, n) values (p, p_ed, p_n) on conflict do nothing;
  select * into r from quiz_progress where player = p and ed = p_ed and n = p_n for update;
  return r;
end $$;

create or replace function herd.quiz_done(p_ed int, p_n int, r herd.quiz_progress) returns jsonb language sql stable set search_path = herd as $$
  select jsonb_build_object('outcome', case r.status when 1 then 'correct' else 'revealed' end, 'label', r.answer, 'points', r.points,
    'answers', quiz_answers_of(p_ed, p_n), 'solved_pct', quiz_pct(p_ed, p_n))
$$;

create or replace function herd.quiz_guess(p uuid, p_ed int, p_n int, txt text) returns jsonb language plpgsql set search_path = herd as $$
declare r quiz_progress; m record; k text;
begin
  txt := left(coalesce(txt, ''), 60); k := herd.key(txt);
  r := quiz_row(p, p_ed, p_n);
  if r.status <> 0 then return quiz_done(p_ed, p_n, r); end if;
  perform quiz_limit('guess', (cfg()).quiz_guess_hourly);
  select * into m from quiz_match(p_ed, p_n, txt);
  if k <> '' and not (k = any (r.tried)) and cardinality(r.tried) < 50 then
    insert into quiz_guesses(ed, n, key, label, c, outcome) values (p_ed, p_n, k, coalesce(m.label, btrim(txt)), 1, m.kind) on conflict (ed, n, key) do update set c = quiz_guesses.c + 1;
    update quiz_progress set tried = tried || k where player = p and ed = p_ed and n = p_n;
  end if;
  if m.kind = 'correct' then
    update quiz_progress set status = 1, answer = m.label, points = 5 - hints, at = herd.now() where player = p and ed = p_ed and n = p_n returning * into r;
    return quiz_done(p_ed, p_n, r);
  end if;
  return jsonb_build_object('outcome', m.kind, 'label', m.label, 'reason', m.reason);
end $$;

create or replace function herd.quiz_hint(p uuid, p_ed int, p_n int) returns jsonb language plpgsql set search_path = herd as $$
declare r quiz_progress;
begin
  r := quiz_row(p, p_ed, p_n);
  if r.status = 0 and r.hints < 4 then update quiz_progress set hints = hints + 1 where player = p and ed = p_ed and n = p_n returning * into r; end if;
  return jsonb_build_object('hints', (select to_jsonb(q.hints[1:r.hints]) from quiz_questions q where q.ed = p_ed and q.n = p_n));
end $$;

create or replace function herd.quiz_limit(p_kind text, mx int) returns void language plpgsql set search_path = herd, extensions, pg_catalog as $$
declare h jsonb := nullif(current_setting('request.headers', true), '')::jsonb; v_ip text; c int;
begin
  v_ip := coalesce(h->>'cf-connecting-ip', btrim(split_part(h->>'x-forwarded-for', ',', 1)));
  if v_ip is null or v_ip = '' then return; end if;
  insert into quiz_limits values (md5(v_ip), date_trunc('hour', now()), p_kind, 1) on conflict (ip, hour, kind) do update set c = quiz_limits.c + 1 returning quiz_limits.c into c;
  if random() < 0.01 then delete from quiz_limits where hour < now() - interval '2 hours'; end if;
  if c > mx then raise exception 'slow-down'; end if;
end $$;

create or replace function herd.quiz_reveal(p uuid, p_ed int, p_n int) returns jsonb language plpgsql set search_path = herd as $$
declare r quiz_progress;
begin
  r := quiz_row(p, p_ed, p_n);
  if r.status = 0 then
    perform quiz_limit('reveal', (cfg()).quiz_reveal_hourly);
    update quiz_progress set status = 2, points = 0, at = herd.now() where player = p and ed = p_ed and n = p_n returning * into r;
  end if;
  return quiz_done(p_ed, p_n, r);
end $$;

create or replace function herd.quiz_state(p uuid) returns jsonb language plpgsql set search_path = herd as $$
declare e quiz_editions;
begin
  select * into e from quiz_editions where ed = quiz_current();
  if not found then
    return jsonb_build_object('ed', null, 'next_starts', (select min(starts) from quiz_editions where starts > herd.now()));
  end if;
  return jsonb_build_object('ed', e.ed, 'ends', e.ends,
    'total', (select coalesce(sum(points), 0) from quiz_progress where player = p and ed = e.ed),
    'questions', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('n', q.n, 'text', q.text, 'topic', q.topic, 'asof', q.asof, 'open', q.open,
        'hints', to_jsonb(q.hints[1:coalesce(r.hints, 0)]), 'status', coalesce(r.status, 0), 'points', r.points, 'answer', r.answer,
        'answers', case when r.status > 0 then quiz_answers_of(e.ed, q.n) end,
        'solved_pct', case when r.status > 0 then quiz_pct(e.ed, q.n) end)) order by q.n)
      from quiz_questions q left join quiz_progress r on r.ed = q.ed and r.n = q.n and r.player = p where q.ed = e.ed));
end $$;

-- Pflege: häufigste Antworten, die nicht als richtig zählten
create or replace view herd.quiz_top_wrong as
  select ed, n, label, c, outcome from herd.quiz_guesses where outcome is distinct from 'correct';
revoke all on herd.quiz_top_wrong from public;

create or replace function public.herd_quiz_state(player uuid default null) returns jsonb language sql security definer set search_path = '' as
$$ select herd.quiz_state(player) $$;
create or replace function public.herd_quiz_guess(player uuid, ed int, n int, answer text) returns jsonb language sql security definer set search_path = '' as
$$ select herd.quiz_guess(player, ed, n, answer) $$;
create or replace function public.herd_quiz_hint(player uuid, ed int, n int) returns jsonb language sql security definer set search_path = '' as
$$ select herd.quiz_hint(player, ed, n) $$;
create or replace function public.herd_quiz_reveal(player uuid, ed int, n int) returns jsonb language sql security definer set search_path = '' as
$$ select herd.quiz_reveal(player, ed, n) $$;
revoke all on all functions in schema herd from public;
revoke all on function public.herd_quiz_state(uuid), public.herd_quiz_guess(uuid, int, int, text), public.herd_quiz_hint(uuid, int, int), public.herd_quiz_reveal(uuid, int, int) from public;
grant execute on function public.herd_quiz_state(uuid), public.herd_quiz_guess(uuid, int, int, text), public.herd_quiz_hint(uuid, int, int), public.herd_quiz_reveal(uuid, int, int) to anon, authenticated;
