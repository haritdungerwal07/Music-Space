FROM node:24-slim

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATABASE_PATH=/app/data/musicspace.db

RUN mkdir -p /app/data
EXPOSE 3000

CMD ["node", "--no-warnings", "src/server.js"]
