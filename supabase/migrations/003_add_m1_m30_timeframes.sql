-- =====================================================================
-- Migration: 003_add_m1_m30_timeframes.sql
-- Expands public.signals.timeframe CHECK constraint to allow M1 and M30.
-- Safe and idempotent to run on existing Supabase databases.
-- =====================================================================

DO $$
DECLARE
  chk_rec RECORD;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'signals'
  ) THEN
    FOR chk_rec IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.signals'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%timeframe%'
    LOOP
      EXECUTE format('ALTER TABLE public.signals DROP CONSTRAINT IF EXISTS %I', chk_rec.conname);
    END LOOP;

    ALTER TABLE public.signals
      ADD CONSTRAINT signals_timeframe_check
      CHECK (timeframe IN ('M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'));
  END IF;
END $$;
