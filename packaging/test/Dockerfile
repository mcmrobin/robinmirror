# A throwaway Debian machine with systemd, for testing install.sh end to end.
ARG BASE=debian:trixie
FROM ${BASE}
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv dbus dbus-user-session curl git ca-certificates xz-utils procps >/dev/null \
	&& apt-get clean && rm -rf /var/lib/apt/lists/* \
	&& useradd -m -s /bin/bash mirror
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
