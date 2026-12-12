# Pin the builder toolchain so builds are reproducible (digest of rust:1-slim).
FROM rust:1-slim@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578 AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo test --release --locked && cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/target/release/unilorin-maps-rust /usr/local/bin/unilorin-maps-rust
EXPOSE 8788
CMD ["unilorin-maps-rust"]
