-- =====================================================================
-- ESKIMO SMART GESTÃO — Migration 0042: agenda (calendário) com lembretes
--   * eventos com data/hora, dia inteiro, repetição (semanal/mensal/anual) e lembrete (minutos antes);
--   * visibilidade: só o autor, os Proprietários ou toda a equipe;
--   * lembretes aparecem no sistema e no navegador; "dispensar" fica registrado por usuário e ocorrência.
-- Sem exclusão: evento é cancelado com motivo (histórico preservado).
-- =====================================================================
CREATE TABLE calendar_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title             text NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 120),
  description       text CHECK (description IS NULL OR length(description) <= 2000),
  starts_at         timestamptz NOT NULL,
  ends_at           timestamptz CHECK (ends_at IS NULL OR ends_at >= starts_at),
  all_day           boolean NOT NULL DEFAULT false,
  visibility        text NOT NULL DEFAULT 'privado' CHECK (visibility IN ('privado', 'proprietarios', 'equipe')),
  recurrence        text NOT NULL DEFAULT 'nenhuma' CHECK (recurrence IN ('nenhuma', 'semanal', 'mensal', 'anual')),
  recurrence_until  date,
  remind_minutes    integer CHECK (remind_minutes IS NULL OR remind_minutes BETWEEN 0 AND 43200),
  created_by        uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  cancelled_at      timestamptz,
  cancelled_by      uuid REFERENCES users(id) ON DELETE RESTRICT,
  cancel_reason     text
);
CREATE INDEX calendar_events_start_idx ON calendar_events (starts_at) WHERE cancelled_at IS NULL;
CREATE TRIGGER calendar_events_touch BEFORE UPDATE ON calendar_events FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER calendar_events_no_delete BEFORE DELETE ON calendar_events FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE calendar_reminder_dismissals (
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  event_id          uuid NOT NULL REFERENCES calendar_events(id) ON DELETE RESTRICT,
  occurrence_start  timestamptz NOT NULL,
  dismissed_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, event_id, occurrence_start)
);
