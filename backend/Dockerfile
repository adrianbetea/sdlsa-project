FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

COPY backend/server.js ./server.js
COPY index.html classic.css app.js ./public/

ENV PORT=3000
EXPOSE 3000
USER node

CMD ["node", "server.js"]