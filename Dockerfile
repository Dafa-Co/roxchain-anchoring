# Three images from one file:
#   docker build --target watcher -t roxchain-anchor-watcher .
#   docker build --target api -t roxchain-anchor-api .
#   docker build --target relayer -t roxchain-anchor-relayer .
FROM node:24-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/verifier/package.json packages/verifier/
COPY packages/relayer/package.json packages/relayer/
COPY apps/verify-web/package.json apps/verify-web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-alpine AS relayer
COPY --from=build /src/dist/relayer.mjs /app/relayer.mjs
USER node
ENV HTTP_HOST=0.0.0.0
EXPOSE 9464
ENTRYPOINT ["node", "/app/relayer.mjs"]

FROM node:24-alpine AS api
COPY --from=build /src/dist/verify-api.mjs /app/verify-api.mjs
USER node
ENV API_HOST=0.0.0.0
EXPOSE 8080
ENTRYPOINT ["node", "/app/verify-api.mjs"]

FROM node:24-alpine AS watcher
COPY --from=build /src/dist/rox-verify.mjs /app/rox-verify.mjs
USER node
ENTRYPOINT ["node", "/app/rox-verify.mjs"]
CMD ["chain", "--follow"]
