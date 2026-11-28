FROM node:22-bookworm-slim

ENV NODE_ENV=development
ENV PATH="/usr/local/bin:${PATH}"

RUN apt-get update \
    && apt-get install -y --no-install-recommends git postgresql-client ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/handbook-deps
COPY package.json ./package.json
RUN npm install --no-audit --no-fund

RUN mkdir -p /workspace \
    && ln -s /opt/handbook-deps/node_modules /workspace/node_modules \
    && chown -R node:node /workspace

USER node
WORKDIR /workspace
EXPOSE 3000
CMD ["bash"]
