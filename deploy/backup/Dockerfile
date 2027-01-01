# PostgreSQL with pgBackRest. The database and the backup service use the same image, because
# PostgreSQL itself hands over its log.
FROM postgres:18.7-alpine
RUN apk add --no-cache "pgbackrest=~2.60" openssl ca-certificates
COPY pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
COPY pos-pgbackrest pos-backup /usr/local/bin/
RUN chmod 755 /usr/local/bin/pos-pgbackrest /usr/local/bin/pos-backup
