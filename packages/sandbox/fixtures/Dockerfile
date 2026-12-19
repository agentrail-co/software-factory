FROM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4
RUN apk add --no-cache git openssh-server python3 \
    && adduser -D -s /bin/sh sandbox \
    && passwd -d sandbox
USER sandbox
