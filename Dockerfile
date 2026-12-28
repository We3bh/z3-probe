FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi
COPY . .
RUN npm run build && npm prune --omit=dev && \
    rm -rf node_modules/lucide-react \
           node_modules/react-dom \
           node_modules/react \
           node_modules/scheduler \
           node_modules/@fontsource-variable \
           node_modules/uplot \
           node_modules/@types \
           node_modules/undici-types && \
    find node_modules -type d -empty -delete

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV COCKPIT_HOST=0.0.0.0
ENV COCKPIT_PORT=8088
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/proto ./proto
USER node
EXPOSE 8088
CMD ["node", "dist/server/index.js"]
