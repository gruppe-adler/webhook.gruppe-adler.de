FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /usr/src/app/

# keeps Express from sending stack traces to clients
ENV NODE_ENV=production

# Install app dependencies
# A wildcard is used to ensure both package.json AND package-lock.json are copied
# where available (npm@5+)
COPY package*.json ./

# Install node_modules
RUN npm ci

# Bundle app source
COPY . .

EXPOSE 80

# run node directly, because npm reports an error when the container is stopped
ENTRYPOINT [ "node", "index.mjs" ]
