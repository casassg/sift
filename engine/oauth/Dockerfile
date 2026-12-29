FROM ubuntu:24.04 AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl clang lld git && rm -rf /var/lib/apt/lists/*

ENV BLOOD_HOME=/root/.blood
ENV PATH="${BLOOD_HOME}/bin:${PATH}"

RUN curl -fsSL https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-v0.0.25-x86_64-unknown-linux-gnu.tar.gz \
    -o /tmp/blood.tar.gz \
    && mkdir -p "${BLOOD_HOME}/toolchains/v0.0.25" "${BLOOD_HOME}/bin" \
    && tar -xzf /tmp/blood.tar.gz -C "${BLOOD_HOME}/toolchains/v0.0.25" --strip-components=1 \
    && ln -sf "${BLOOD_HOME}/toolchains/v0.0.25/blood" "${BLOOD_HOME}/bin/blood" \
    && rm -f /tmp/blood.tar.gz

WORKDIR /src/engine
COPY engine/ .

RUN blood pkg fetch --frozen || blood pkg lock
RUN blood build sift_oauth.main --opt 2 -o /usr/local/bin/sift_oauth

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /usr/local/bin/sift_oauth /usr/local/bin/sift_oauth
ENV PORT=8787
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/sift_oauth"]
