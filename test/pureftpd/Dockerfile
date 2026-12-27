FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && \
    apt-get install -y --no-install-recommends pure-ftpd rsyslog && \
    rm -rf /var/lib/apt/lists/*

RUN groupadd ftpgroup && \
    useradd -g ftpgroup -d /home/ftpusers -s /usr/sbin/nologin ftpuser && \
    mkdir -p /home/ftpusers/bob/fixtures /etc/pure-ftpd/passwd /var/log/pure-ftpd

COPY ./fixtures /home/ftpusers/bob/fixtures
RUN chown -R ftpuser:ftpgroup /home/ftpusers && chmod 755 /home/ftpusers

RUN echo "" >> /etc/rsyslog.conf && \
    echo "#PureFTP Custom Logging" >> /etc/rsyslog.conf && \
    echo "ftp.* /var/log/pure-ftpd/pureftpd.log" >> /etc/rsyslog.conf

COPY run.sh /run.sh
RUN chmod u+x /run.sh

ENV PUBLICHOST=localhost

VOLUME ["/home/ftpusers", "/etc/pure-ftpd/passwd"]

CMD ["/bin/sh", "-c", "/run.sh -c 5 -C 5 -l puredb:/etc/pure-ftpd/pureftpd.pdb -E -H -j -R -P $PUBLICHOST -p 30000:30009"]

EXPOSE 21 30000-30009
