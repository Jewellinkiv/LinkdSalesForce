FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --chown=node:node scripts/jewellink ./scripts/jewellink
USER node
CMD ["node","--import","tsx","scripts/jewellink/run.ts"]
