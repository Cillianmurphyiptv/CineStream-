FROM node:22-alpine
WORKDIR /app
COPY package.json server.js matching.js ./
COPY providers ./providers
ENV NODE_ENV=production
EXPOSE 10000
USER node
CMD ["node", "server.js"]
