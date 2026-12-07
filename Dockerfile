# syntax=docker/dockerfile:1
# fs (core) — one image that serves the API and the web UI.
#
#   docker build -t fs-core .
#   docker run -p 3000:3000 -v fs-data:/data fs-core
#
# It is also a base image: a private edition (fs_Pro) can start FROM it, add its own code and
# change CMD to its own entry file. See docs/DOCKER.md.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/agent/package.json packages/agent/
COPY packages/auth-sso/package.json packages/auth-sso/
COPY packages/cloud-sync/package.json packages/cloud-sync/
COPY packages/onlyoffice/package.json packages/onlyoffice/
COPY packages/storage-s3/package.json packages/storage-s3/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    FS_DATA_DIR=/data \
    FS_PDF_FONT=/app/fonts/NotoSansTC.ttf
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages packages
COPY --from=build /app/apps/server apps/server
COPY --from=build /app/apps/web/dist apps/web/dist
# Chinese / Japanese text in the PDFs the AI assistant writes needs a font (the image has none). Noto Sans TC, SIL Open Font License 1.1,
# pinned to a google/fonts commit and checked against its SHA-256, so a changed download fails the build instead of shipping silently.
RUN mkdir -p /app/fonts   # made first: ADD's --chmod would otherwise also strip the folder's execute bit
ADD --chmod=0644 --checksum=sha256:864727d210d54f2537bbe23b3a839436c3992af72de9322af5270897246bd44f \
    https://github.com/google/fonts/raw/4662aa00aa3cbe69de11428b65ead922c2ab9683/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf /app/fonts/NotoSansTC.ttf
# The data directory (database, stored files, the two-step signing key) lives in a volume, owned by the unprivileged user.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# The entry file is the CMD, so an extending image only has to replace CMD.
ENTRYPOINT ["node", "--import", "tsx"]
CMD ["apps/server/src/main.ts"]
