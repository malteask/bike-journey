FROM node:22-alpine
LABEL app=bike-journey
# catt: sends the TV view to the Chromecast (DashCast receiver)
RUN apk add --no-cache python3 py3-pip && pip install --no-cache-dir --break-system-packages catt==0.13.3
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server ./server
COPY public ./public
ENV NODE_ENV=production TZ=Europe/Stockholm
USER node
EXPOSE 8790
CMD ["node", "server/index.js"]
