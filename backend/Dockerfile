FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=5000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --chown=node:node . .
USER node
EXPOSE 5000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/ready', {signal:AbortSignal.timeout(3500)}).then(async r=>{if(!r.ok || (await r.json()).status!=='ready') process.exitCode=1}).catch(()=>process.exitCode=1)"]
CMD ["node", "server.js"]
