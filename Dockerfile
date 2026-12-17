# Build and run stages are split so the image that ships does not carry the
# TypeScript compiler or the dev dependencies.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# Run as a non-root user. Nothing here needs to write to the filesystem.
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
