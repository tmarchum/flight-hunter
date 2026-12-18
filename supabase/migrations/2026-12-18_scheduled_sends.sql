-- Delayed/scheduled customer sends.
-- The auto pipeline searches immediately but HOLDS the offer; the sweep
-- dispatches it once offer_send_at is due. Post-payment full details are held
-- until full_send_at. New 'scheduled' status had to be added to the status
-- check constraint (its absence silently rejected the scheduling write and
-- left rows stuck in 'searching').

alter table requests add column if not exists offer_send_at timestamptz;
alter table requests add column if not exists full_send_at  timestamptz;

alter table requests drop constraint if exists requests_status_check;
alter table requests add constraint requests_status_check check (
  status = any (array[
    'pending','searching','found','sent_price','awaiting_payment',
    'paid','sent','not_found','failed','scheduled'
  ]::text[])
);

-- Delay knobs (minutes). Editable from the admin panel.
insert into settings (key, value) values
  ('delay_auto_min',     '30'),
  ('delay_personal_min', '1440'),
  ('delay_full_min',     '5')
on conflict (key) do nothing;
