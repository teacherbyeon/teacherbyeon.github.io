begin;
create table public.school_notices (
 id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(),
 title text not null check(length(trim(title)) between 1 and 160), body text not null check(length(body)<=30000),
 public_post boolean not null default false, classes text[] not null default '{}', pinned boolean not null default false,
 attachment text check(length(attachment)<=4194304), filename text, mime text check(mime in ('application/pdf','image/jpeg','image/png')),
 check(public_post or cardinality(classes)>0)
);
alter table public.school_notices enable row level security;
revoke all on public.school_notices from public,anon,authenticated;
grant select on public.school_notices to anon,authenticated;
grant insert,update,delete on public.school_notices to authenticated;
create policy public_read on public.school_notices for select using(public_post);
create policy class_read on public.school_notices for select to authenticated using(exists(select 1 from public.profiles p where p.user_id=auth.uid() and p.active and p.role='student' and (p.school_level||'|'||p.grade::text||'|'||p.class_name)=any(classes)));
create policy teacher_manage on public.school_notices for all to authenticated using(exists(select 1 from public.profiles p where p.user_id=auth.uid() and p.active and p.role='admin')) with check(exists(select 1 from public.profiles p where p.user_id=auth.uid() and p.active and p.role='admin'));
commit;
