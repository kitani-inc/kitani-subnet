BEGIN;
CREATE TABLE IF NOT EXISTS public.subnet_roster_preferences (
  coldkey text NOT NULL CHECK (length(coldkey) BETWEEN 47 AND 48),
  hotkey text NOT NULL CHECK (length(hotkey) BETWEEN 47 AND 48),
  preference text NOT NULL CHECK (preference IN ('auto','open')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hotkey,coldkey)
);
REVOKE ALL ON public.subnet_roster_preferences FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.subnet_roster_preferences TO kitani_app;
COMMIT;
