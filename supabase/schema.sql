-- Company Meals: database tables for Supabase (Postgres).
-- Run this once: Supabase dashboard > SQL Editor > paste > Run. It is safe to run again.
--
-- Only the server talks to these tables, with the secret (service role) key.
-- Row level security is on with no policies, so the public (anon) key can read nothing.

-- One row: the company's settings and the admin login.
create table if not exists meal_settings (
  id               smallint primary key default 1 check (id = 1),
  company          text    not null,
  admin_user       text    not null,
  salt             text    not null,
  pass_hash        text    not null,
  default_password boolean not null default true,  -- true until the admin sets their own password
  cutoff           text    not null default '09:00' check (cutoff ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  next_id          bigint  not null default 1      -- the next id the server hands out
);

-- Staff. They log in with their mobile number.
create table if not exists meal_users (
  id     text primary key,
  name   text not null,
  mobile text not null unique
);

-- Single dishes, each veg or non-veg.
create table if not exists meal_items (
  id   text primary key,
  name text not null,
  type text not null check (type in ('veg', 'nonveg'))
);

-- A pack is a group of items served together.
-- days: the weekdays it is served, 0 = Monday ... 6 = Sunday.
create table if not exists meal_packs (
  id   text primary key,
  name text not null,
  days smallint[] not null default '{}' check (days <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[])
);

-- Which items are in which pack.
create table if not exists meal_pack_items (
  pack_id    text not null references meal_packs (id) on delete cascade,
  item_id    text not null references meal_items (id) on delete cascade,
  sort_order integer not null default 0,
  primary key (pack_id, item_id)
);
create index if not exists meal_pack_items_item on meal_pack_items (item_id);

-- What each person answered for each date. pack_id null means "not needed".
create table if not exists meal_choices (
  date    date not null,
  user_id text not null references meal_users (id) on delete cascade,
  pack_id text references meal_packs (id) on delete cascade,
  primary key (date, user_id)
);
create index if not exists meal_choices_pack on meal_choices (pack_id);

-- Complaints staff raised about an item. The names are kept so a complaint
-- still reads properly after its item or user is removed.
create table if not exists meal_complaints (
  id         text primary key,
  item_id    text references meal_items (id) on delete set null,
  item_name  text not null,
  user_id    text references meal_users (id) on delete set null,
  user_name  text not null,
  text       text not null,
  created_at timestamptz not null default now(),
  resolved   boolean not null default false
);
create index if not exists meal_complaints_user on meal_complaints (user_id);

-- Who is logged in.
create table if not exists meal_sessions (
  token      text primary key,
  role       text not null check (role in ('admin', 'user')),
  user_id    text references meal_users (id) on delete cascade,
  expires_at timestamptz not null
);

-- A pack is non-veg as soon as one of its items is. Handy for reports.
create or replace view meal_pack_types with (security_invoker = true) as
select p.id, p.name, p.days,
       case when bool_or(i.type = 'nonveg') then 'nonveg' else 'veg' end as type
from meal_packs p
left join meal_pack_items pi on pi.pack_id = p.id
left join meal_items i on i.id = pi.item_id
group by p.id;

alter table meal_settings   enable row level security;
alter table meal_users      enable row level security;
alter table meal_items      enable row level security;
alter table meal_packs      enable row level security;
alter table meal_pack_items enable row level security;
alter table meal_choices    enable row level security;
alter table meal_complaints enable row level security;
alter table meal_sessions   enable row level security;
