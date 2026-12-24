-- Suggestions for the website itself, sent from /suggest. They use the same
-- WhatsApp approval as every other submission and are forwarded privately to
-- the administrator.

ALTER TABLE public.community_verification_actions
  DROP CONSTRAINT IF EXISTS community_verification_actions_action_type_check;
ALTER TABLE public.community_verification_actions
  ADD CONSTRAINT community_verification_actions_action_type_check CHECK (action_type IN (
    'provider_create', 'provider_update', 'provider_delete', 'provider_review',
    'wiki_create', 'wiki_update', 'wiki_delete', 'site_suggestion'
  ));

CREATE TABLE public.site_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 1400),
  requester_whatsapp TEXT NOT NULL CHECK (requester_whatsapp ~ '^\+[1-9][0-9]{7,14}$'),
  verification_method TEXT NOT NULL CHECK (verification_method IN ('whatsapp_inbound', 'trusted_session')),
  verification_action_id UUID NOT NULL UNIQUE
    REFERENCES public.community_verification_actions(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  previewed_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ
);

CREATE INDEX site_suggestions_undelivered_idx
  ON public.site_suggestions (created_at)
  WHERE delivered_at IS NULL;

ALTER TABLE public.site_suggestions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.site_suggestions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.site_suggestions TO service_role;

COMMENT ON TABLE public.site_suggestions IS
  'Private website suggestions with the verified WhatsApp number that sent them.';
COMMENT ON COLUMN public.site_suggestions.previewed_at IS
  'When a shortened version was sent as a WhatsApp template; the full text is still undelivered.';
COMMENT ON COLUMN public.site_suggestions.delivered_at IS
  'When the full text was sent to the administrator on WhatsApp.';

-- Safe to repeat: a browser can retry after the write committed but its HTTP
-- response was lost.
CREATE OR REPLACE FUNCTION public.complete_verified_site_suggestion(p_action_id UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_action public.community_verification_actions%ROWTYPE;
  v_suggestion_id UUID;
BEGIN
  SELECT actions.* INTO v_action
  FROM public.community_verification_actions AS actions
  WHERE actions.id = p_action_id
  FOR UPDATE;

  IF NOT FOUND OR v_action.action_type <> 'site_suggestion' THEN
    RAISE EXCEPTION 'Verified suggestion is unavailable' USING ERRCODE = '22023';
  END IF;
  IF v_action.status = 'completed' AND v_action.result_id IS NOT NULL THEN
    RETURN v_action.result_id;
  END IF;
  IF v_action.status <> 'verified' OR v_action.consumed_at IS NOT NULL
    OR v_action.expires_at <= now() THEN
    RAISE EXCEPTION 'Verified suggestion is unavailable' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.site_suggestions (
    message, requester_whatsapp, verification_method, verification_action_id
  ) VALUES (
    v_action.payload->>'message',
    v_action.requester_whatsapp,
    v_action.verification_method,
    v_action.id
  )
  RETURNING id INTO v_suggestion_id;

  UPDATE public.community_verification_actions
  SET status = 'completed', consumed_at = now(), result_id = v_suggestion_id
  WHERE id = v_action.id;

  RETURN v_suggestion_id;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_verified_site_suggestion(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_verified_site_suggestion(UUID) TO service_role;
