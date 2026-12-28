# Duolo for a browser (docs/design/web-client.md): `duolo serve --web`, with what agents need to work in.
#
# Built from the files of a release, for both architectures without compiling (.github/workflows/release-published.yml):
#
#   <context>/amd64/duolo  <context>/arm64/duolo  <context>/web/{index.html,build.txt,assets}
FROM node:22-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl gh git jq less openssh-client procps python3 ripgrep tini unzip \
  && rm -rf /var/lib/apt/lists/* \
  # The image's own user, uid 1000, under Duolo's name. Agents don't run as root: some refuse to work without asking then.
  && groupmod -n duolo node && usermod -l duolo -d /home/duolo -m -s /bin/bash node \
  # Login shells set PATH anew, and agents are looked for in the one they have.
  && printf 'export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"\n' > /etc/profile.d/duolo.sh

ARG TARGETARCH
COPY --chmod=755 ${TARGETARCH}/duolo /opt/duolo/duolo
COPY web /opt/duolo/web
RUN ln -s /opt/duolo/duolo /usr/local/bin/duolo

USER duolo
WORKDIR /home/duolo
# Agents installed with npm go to the home folder: they, their sign-ins, the projects and ~/.duolo outlive the container.
ENV HOME=/home/duolo SHELL=/bin/bash LANG=C.UTF-8 \
  NPM_CONFIG_PREFIX=/home/duolo/.npm-global \
  PATH=/home/duolo/.npm-global/bin:/home/duolo/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
VOLUME /home/duolo

EXPOSE 7420
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD curl -fsS -o /dev/null http://127.0.0.1:7420/ || exit 1
# tini takes in the processes agents leave behind. All of the container's addresses: which of them can be reached from
# outside is up to the ports that are published.
ENTRYPOINT ["tini", "--"]
CMD ["duolo", "serve", "--web", "--bind", "0.0.0.0"]
