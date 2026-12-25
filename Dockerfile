FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node-build
# Keep copied libraries discoverable by vulnerability scanners, with their licenses.
RUN mkdir -p /runtime/usr/lib /runtime/var/lib/dpkg/status.d /runtime/usr/share/doc && \
    for package in libatomic1 libgcc-s1 libstdc++6; do \
      dpkg-query -s "$package" > "/runtime/var/lib/dpkg/status.d/$package"; \
      cp -Lr "/usr/share/doc/$package" /runtime/usr/share/doc/; \
    done && \
    cp -L /usr/lib/*-linux-gnu/libatomic.so.1 /usr/lib/*-linux-gnu/libgcc_s.so.1 /usr/lib/*-linux-gnu/libstdc++.so.6 /runtime/usr/lib/
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY runtime/node-source.json scripts/build-node.py ./
RUN python3 build-node.py
FROM node-build AS dependencies
# Refresh the initial inventory from the packages actually installed by apt.
COPY scripts/runtime-libraries.py runtime/debian.json /build/
RUN python3 /build/runtime-libraries.py
COPY test/node-zlib.c scripts/check-node.py /build/
RUN python3 /build/check-node.py
WORKDIR /app
COPY tools.lock.json ./
COPY scripts/bootstrap-npm.py ./scripts/
RUN python3 scripts/bootstrap-npm.py
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY web ./web
COPY bin ./bin
COPY test/*.test.mjs ./test/
COPY examples/dogfood ./examples/dogfood
COPY examples/alertmanager-shadow.yml ./examples/
COPY scripts/release-guard.mjs scripts/node-sbom.py ./scripts/
COPY runtime/node-source.json ./runtime/
RUN /build/node --test test/*.test.mjs
RUN mkdir /data && chown node:node /data


FROM gcr.io/distroless/base-nossl-debian13:nonroot@sha256:a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b
LABEL org.opencontainers.image.source="https://github.com/m1ngshum/alert-lab" org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=dependencies /build/node /usr/local/bin/node
COPY --from=dependencies /build/NODE-LICENSE /usr/share/doc/node/LICENSE
COPY --from=dependencies /build/node-build.json /usr/share/doc/node/build.json
COPY --from=dependencies /runtime/ /
COPY --from=dependencies --chown=1000:1000 /data /data
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY LICENSE ./LICENSE
COPY server ./server
COPY web ./web
COPY bin ./bin
USER 1000:1000
ENV NODE_ENV=production PORT=8080 DB_PATH=/data/alert-lab.db PATH=/usr/local/bin:/usr/bin:/bin
EXPOSE 8080
CMD ["/usr/local/bin/node", "server/main.mjs"]
