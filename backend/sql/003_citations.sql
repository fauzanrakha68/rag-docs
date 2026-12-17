alter table message_sources
  add column if not exists n int,
  add column if not exists snippet text;