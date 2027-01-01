#!/bin/sh
# Runs once, as the superuser, when the database volume is first created.
# pos_owner runs migrations and owns the tables. pos_app serves requests and cannot bypass RLS.
set -eu

# From files in production.
: "${DB_OWNER_PASSWORD:=$(cat "$DB_OWNER_PASSWORD_FILE")}"
: "${DB_APP_PASSWORD:=$(cat "$DB_APP_PASSWORD_FILE")}"

psql --set ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set owner_password="$DB_OWNER_PASSWORD" \
  --set app_password="$DB_APP_PASSWORD" \
  --set database="$POSTGRES_DB" <<'SQL'
CREATE ROLE pos_owner LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD :'owner_password';
CREATE ROLE pos_app   LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD :'app_password';
ALTER DATABASE :"database" OWNER TO pos_owner;
SQL
