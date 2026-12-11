# check=skip=InvalidDefaultArgInFrom
ARG RECIPE_IMAGE
FROM node:22-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM ${RECIPE_IMAGE}
USER root
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /build/package.json /opt/icm-studio-runner/package.json
COPY --from=build /build/dist /opt/icm-studio-runner/dist
COPY --from=build /build/node_modules /opt/icm-studio-runner/node_modules
RUN mkdir -m 0700 /var/lib/icm-studio-runner \
    && chown nobody /var/lib/icm-studio-runner \
    && ln -sT /var/lib/icm-studio-runner/job/in /in \
    && ln -sT /var/lib/icm-studio-runner/job/out /out
USER nobody
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/node", "/opt/icm-studio-runner/dist/main.js"]
