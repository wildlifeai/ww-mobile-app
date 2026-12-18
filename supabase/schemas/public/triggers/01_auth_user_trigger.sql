-- Trigger to automatically create public.users entry when auth.users is created
-- This ensures UUID consistency between auth.users and public.users
-- MVP2: Also assigns new users to the General organisation by default using user_roles

-- Function to handle new user creation
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  general_org_id uuid;
  v_firstname text;
  v_surname text;
  v_name text;
BEGIN
  -- Google sign-in (#159) sends given_name and family_name; use them when present,
  -- so a two-word first name is not split. The apps' email sign-up sends `name`,
  -- and Google also sends `name` and `full_name`, so those follow.
  v_name := COALESCE(
    NULLIF(NEW.raw_user_meta_data->>'name', ''),
    NULLIF(NEW.raw_user_meta_data->>'full_name', ''),
    NEW.email
  );

  -- Otherwise split the name into firstname and surname
  -- If name contains space, split on first space
  -- Otherwise, use full name as firstname and email domain as surname
  -- position()/substring(... from ...) are SQL-syntax constructs (not search_path
  -- resolved); split_part is a catalog function so qualify it for search_path=''.
  IF NULLIF(NEW.raw_user_meta_data->>'given_name', '') IS NOT NULL THEN
    v_firstname := NEW.raw_user_meta_data->>'given_name';
    v_surname := COALESCE(
      NULLIF(NEW.raw_user_meta_data->>'family_name', ''),
      pg_catalog.split_part(NEW.email, '@', 1)
    );
  ELSIF position(' ' IN v_name) > 0 THEN
    v_firstname := pg_catalog.split_part(v_name, ' ', 1);
    v_surname := substring(v_name from position(' ' IN v_name) + 1);
  ELSE
    v_firstname := v_name;
    v_surname := pg_catalog.split_part(NEW.email, '@', 1);
  END IF;

  -- firstname and surname are NOT NULL. A sign-up with neither an email nor a name
  -- (a phone sign-up, if one is ever enabled) would leave both NULL.
  v_firstname := COALESCE(NULLIF(v_firstname, ''), 'User');
  v_surname := COALESCE(v_surname, '');

  -- Create public.users entry (email mirrored so public views avoid auth.users).
  -- Outside the exception block below on purpose: if the profile cannot be written,
  -- the sign-up must fail, not leave an account with no profile (a catch-all here
  -- used to log a warning and carry on).
  INSERT INTO public.users (id, firstname, surname, email, modified_by)
  VALUES (NEW.id, v_firstname, v_surname, NEW.email, NEW.id);

  -- Enrolment in General is best effort: a failure here is logged, the account and
  -- its profile stay.
  BEGIN
    -- MVP2: Auto-assign to General organisation
    -- Get the General organisation ID (slug = 'general')
    SELECT id INTO general_org_id
    FROM public.organisations
    WHERE slug = 'general'
    AND deleted_at IS NULL
    LIMIT 1;

    -- Only assign if General organisation exists, and never to the shared demo account
    -- (app_metadata.is_demo, the website's public "Try the demo" login): anyone can take
    -- its token, and General's organisation_member would let it create projects and
    -- register cameras (#332).
    IF general_org_id IS NOT NULL
       AND NEW.raw_app_meta_data->>'is_demo' IS DISTINCT FROM 'true' THEN
      -- Any live role in General already counts: one role per scope (#248).
      IF NOT EXISTS (
        SELECT 1 FROM public.user_roles
        WHERE user_id = NEW.id
        AND scope_type = 'organisation'
        AND scope_id = general_org_id
        AND is_active = true
        AND deleted_at IS NULL
      ) THEN
        INSERT INTO public.user_roles (
          user_id, 
          role, 
          scope_type, 
          scope_id, 
          granted_by,
          modified_by,
          is_active
        )
        VALUES (
          NEW.id, 
          'organisation_member', 
          'organisation', 
          general_org_id, 
          NEW.id, -- Self-granted via system trigger
          NEW.id, -- Modified by self (system trigger)
          true
        );
      END IF;
    END IF;

    RAISE NOTICE 'Auto-assigning user % to General organisation (%)', NEW.id, general_org_id;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'Failed to auto-assign user % to General organisation: %', NEW.id, SQLERRM;
  END;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

-- Trigger that fires after auth.users insert
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- Keep public.users.email in sync when a user changes their auth email.
-- Lets public views read email from public.users instead of the restricted
-- auth.users (which 403s for the authenticated role under security_invoker).
CREATE OR REPLACE FUNCTION public.sync_user_email()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE public.users
  SET email = NEW.email, updated_at = pg_catalog.now()
  WHERE id = NEW.id AND email IS DISTINCT FROM NEW.email;
  RETURN NEW;
END;
-- search_path='' (.agents/skills/references/rls-and-security.md): fully-qualify all calls to prevent
-- search-path hijacking of this SECURITY DEFINER function.
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

DROP TRIGGER IF EXISTS on_auth_user_email_updated ON auth.users;
CREATE TRIGGER on_auth_user_email_updated
  AFTER UPDATE OF email ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_user_email();

-- The demo account holds no organisation role (#332), but handle_new_user sees only the row
-- as inserted, and the Auth admin API inserts a user first and sets its app metadata after
-- (#434). So when is_demo turns true, end the account's live organisation roles, as
-- remove_project_member ends a role. Its project roles stay.
CREATE OR REPLACE FUNCTION public.end_demo_organisation_roles()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE public.user_roles
  SET deleted_at = pg_catalog.now()
  WHERE
    user_id = NEW.id
    AND scope_type = 'organisation'
    AND deleted_at IS NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

DROP TRIGGER IF EXISTS on_auth_user_demo_flagged ON auth.users;
CREATE TRIGGER on_auth_user_demo_flagged
  AFTER UPDATE OF raw_app_meta_data ON auth.users
  FOR EACH ROW
  WHEN (
    new.raw_app_meta_data ->> 'is_demo' = 'true'
    AND old.raw_app_meta_data ->> 'is_demo' IS DISTINCT FROM 'true'
  )
  EXECUTE FUNCTION public.end_demo_organisation_roles();

-- The demo account's sign-in details and profile are fixed (#460). Anyone can take its
-- session from the website's "Try the demo", and Supabase Auth's PUT /auth/v1/user would let
-- that session set a new password (the demo then fails for everyone), email, phone or
-- user_metadata (shown to every later visitor). Auth runs a user's update and the admin
-- API's as the same role, so the role cannot tell them apart: a change goes through only in
-- a transaction that sets ww.allow_demo_auth_change to 'on', as the dev seed and the
-- rotation step in USER-CREDENTIALS-REFERENCE.md do. Sign-in writes none of these columns.
-- Auth sends an email change's messages before it saves, so a refused change can still mail
-- a link; the link does not work.
CREATE OR REPLACE FUNCTION public.refuse_demo_auth_change()
RETURNS TRIGGER AS $$
BEGIN
  IF pg_catalog.current_setting('ww.allow_demo_auth_change', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF
    NEW.encrypted_password IS DISTINCT FROM OLD.encrypted_password
    OR NEW.email IS DISTINCT FROM OLD.email
    OR NEW.email_change IS DISTINCT FROM OLD.email_change
    OR NEW.phone IS DISTINCT FROM OLD.phone
    OR NEW.phone_change IS DISTINCT FROM OLD.phone_change
    OR NEW.raw_user_meta_data IS DISTINCT FROM OLD.raw_user_meta_data
  THEN
    RAISE EXCEPTION 'The demo account''s password, email, phone and profile cannot be changed'
    USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = '';

DROP TRIGGER IF EXISTS on_auth_user_demo_locked ON auth.users;
CREATE TRIGGER on_auth_user_demo_locked
  BEFORE UPDATE ON auth.users
  FOR EACH ROW
  WHEN (old.raw_app_meta_data ->> 'is_demo' = 'true')
  EXECUTE FUNCTION public.refuse_demo_auth_change();
