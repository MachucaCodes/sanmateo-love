-- Review photos now go through the server, which checks the WhatsApp approval
-- first. Remove the policy that let anyone upload to the bucket directly.
DROP POLICY IF EXISTS "Public can upload review images" ON storage.objects;
