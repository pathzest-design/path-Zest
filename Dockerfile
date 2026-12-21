FROM node:22-alpine
WORKDIR /app
COPY . .
RUN mkdir -p data && chown node data
USER node
EXPOSE 3000
CMD ["node","server.js"]
