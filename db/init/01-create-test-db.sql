-- Runs once, on a fresh pgdata volume only (Postgres entrypoint behaviour).
-- Separate database for `cd backend && npm test`, so tests never touch dev data.
-- The backend's migrations create the vector extension inside it.
CREATE DATABASE ragapp_test OWNER ragapp;
