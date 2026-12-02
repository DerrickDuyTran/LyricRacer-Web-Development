-- Tables only, for a hosted database (e.g. Neon). Paste into its SQL editor.
-- For local setup, use setup.sql (npm run setup) instead.

CREATE TABLE IF NOT EXISTS users (
  google_id VARCHAR(255) PRIMARY KEY,
  name VARCHAR(255) NOT NULL
);

CREATE TABLE IF NOT EXISTS scores (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL REFERENCES users(google_id),
  song_title VARCHAR(255) NOT NULL,
  score INT NOT NULL
);
