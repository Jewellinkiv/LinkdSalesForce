FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --chown=node:node scripts/jewellink/directory.ts ./scripts/jewellink/
COPY --chown=node:node scripts/withdrawals ./scripts/withdrawals
USER node
CMD ["node","--import","tsx","scripts/withdrawals/run.ts"]
