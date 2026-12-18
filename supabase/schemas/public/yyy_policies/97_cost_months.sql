-- cost_months RLS (#417): the bill is for system admins only, to read and to type.
CREATE POLICY "Admins read cost months"
  ON cost_months
  FOR SELECT
  TO authenticated
  USING (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );

CREATE POLICY "Admins insert cost months"
  ON cost_months
  FOR INSERT
  TO authenticated
  WITH CHECK (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );

CREATE POLICY "Admins update cost months"
  ON cost_months
  FOR UPDATE
  TO authenticated
  USING (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  )
  WITH CHECK (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );

CREATE POLICY "Admins delete cost months"
  ON cost_months
  FOR DELETE
  TO authenticated
  USING (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );
