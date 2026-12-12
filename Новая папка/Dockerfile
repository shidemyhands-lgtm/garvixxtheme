FROM node:22-alpine
WORKDIR /app
COPY package.json server.js index.html ./
ENV PORT=8787
EXPOSE 8787
CMD ["node", "server.js"]
