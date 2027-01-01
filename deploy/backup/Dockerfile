# PostgreSQL with pgBackRest. The database and the backup service use the same image, because
# PostgreSQL itself hands over its log.
FROM postgres:18.7-alpine
# The fixes since the image was published. su-exec does the same as the gosu of the image, which was
# built with an old version of Go with known vulnerabilities.
RUN apk upgrade --no-cache \
  && apk add --no-cache "pgbackrest=~2.60" openssl ca-certificates su-exec \
  && rm /usr/local/bin/gosu && ln -s /sbin/su-exec /usr/bin/gosu
COPY pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
COPY pos-pgbackrest pos-backup /usr/local/bin/
RUN chmod 755 /usr/local/bin/pos-pgbackrest /usr/local/bin/pos-backup
