FROM node:24-trixie-slim

# FFmpeg makes the video qualities. The drivers let it use Intel and AMD graphics; NVIDIA brings its own.
RUN sed -i 's/^Components: main/Components: main non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg mesa-va-drivers \
  && if [ "$(dpkg --print-architecture)" = amd64 ]; then apt-get install -y --no-install-recommends intel-media-va-driver-non-free; fi \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY deploy/entrypoint.sh /entrypoint.sh

RUN mkdir -p /app/data /app/uploads \
  && chown -R node:node /app

EXPOSE 3030
VOLUME ["/app/data", "/app/uploads"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.PORT||3030;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Starts as root only to look up the graphics card, then runs the site as the user "node"
ENTRYPOINT ["sh", "/entrypoint.sh"]
CMD ["node", "server.js"]
