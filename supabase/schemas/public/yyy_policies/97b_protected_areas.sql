-- protected_areas RLS (#442): public open data, read by any signed-in user. Nothing to write
-- through: authenticated holds no write grant (98_authenticated_write_grants.sql).
CREATE POLICY "Signed-in users read protected areas"
  ON protected_areas
  FOR SELECT
  TO authenticated
  USING (true);
