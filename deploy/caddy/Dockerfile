FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS builder
ENV CGO_ENABLED=0 GOMAXPROCS=1 GOMEMLIMIT=470MiB GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download \
 && go mod verify \
 && go build -mod=readonly -trimpath -buildvcs=false -o /caddy github.com/caddyserver/caddy/v2/cmd/caddy

FROM caddy:2.11.9@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7
RUN apk upgrade --no-cache
COPY --from=builder /caddy /usr/bin/caddy
