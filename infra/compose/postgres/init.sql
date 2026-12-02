-- Database-per-service: each service owns its schema; no service reads another's tables.
-- Locally they share one Postgres instance to save RAM; in the cloud they can be split.
CREATE DATABASE catalog;
CREATE DATABASE orders;
CREATE DATABASE payments;
CREATE DATABASE notifications;

-- pg_stat_statements: "which queries take the most total time?" -> the first tool when the DB is slow.
\c catalog
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\c orders
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\c payments
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\c notifications
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
