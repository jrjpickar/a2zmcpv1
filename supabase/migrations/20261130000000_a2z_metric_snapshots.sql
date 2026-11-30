create table if not exists public.a2z_metric_snapshots (
  id bigserial primary key,
  taken_at timestamptz not null,
  period text not null check (period in ('raw', 'hour', 'day')),
  metric text not null,
  value numeric not null,
  dims jsonb not null default '{}',
  source text not null
);
create index if not exists a2z_metrics_lookup on public.a2z_metric_snapshots (metric, period, taken_at desc);
create unique index if not exists a2z_metrics_bucket on public.a2z_metric_snapshots (period, taken_at, metric, dims, source) where period <> 'raw';
alter table public.a2z_metric_snapshots enable row level security;
revoke all on public.a2z_metric_snapshots from anon, authenticated;
grant select, insert, update, delete on public.a2z_metric_snapshots to service_role;

create or replace function public.a2z_record_metrics(batch jsonb)
returns void language plpgsql set search_path = public as $$
begin
  perform pg_advisory_xact_lock(2657531);
  insert into a2z_metric_snapshots(taken_at, period, metric, value, dims, source)
  select b.taken_at, 'raw', b.metric, b.value, b.dims, b.source
  from jsonb_to_recordset(batch) b(taken_at timestamptz, metric text, value numeric, dims jsonb, source text)
  left join lateral (
    select s.value, s.dims from a2z_metric_snapshots s where s.period = 'raw'
      and s.metric = b.metric and s.source = b.source and s.dims - 'sourceTime' = b.dims - 'sourceTime'
    order by s.taken_at desc, s.id desc limit 1
  ) prev on true
  where prev.value is distinct from b.value or prev.dims is distinct from b.dims;
end $$;

create or replace function public.a2z_rollup_metrics(cutoff timestamptz)
returns void language plpgsql set search_path = public as $$
begin
  perform pg_advisory_xact_lock(2657531);
  insert into a2z_metric_snapshots(taken_at, period, metric, value, dims, source)
  select date_trunc(bucket.period, s.taken_at, 'UTC'), bucket.period, s.metric,
    avg(s.value), s.dims - 'sourceTime', s.source
  from a2z_metric_snapshots s cross join (values ('hour'), ('day')) bucket(period)
  where s.period = 'raw' and s.taken_at < date_trunc('day', cutoff, 'UTC')
  group by 1, 2, 3, 5, 6
  on conflict (period, taken_at, metric, dims, source) where period <> 'raw'
  do update set value = excluded.value;
  delete from a2z_metric_snapshots where (period = 'raw' and taken_at < date_trunc('day', cutoff, 'UTC') - interval '14 days')
    or (period = 'hour' and taken_at < date_trunc('day', cutoff, 'UTC') - interval '180 days');
end $$;
revoke all on function public.a2z_record_metrics(jsonb), public.a2z_rollup_metrics(timestamptz) from public, anon, authenticated;
grant execute on function public.a2z_record_metrics(jsonb), public.a2z_rollup_metrics(timestamptz) to service_role;
grant usage, select on sequence public.a2z_metric_snapshots_id_seq to service_role;
