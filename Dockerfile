FROM node:24-alpine

ENV LANG=C.UTF-8
ENV NODE_ENV=production

WORKDIR /plejd

COPY package.json package-lock.json ./

RUN npm ci --omit=dev --omit=optional --no-audit --no-fund

COPY . .

ENTRYPOINT ["node", "/plejd/main.js"]
