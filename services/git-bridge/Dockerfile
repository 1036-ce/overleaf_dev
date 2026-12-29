# --------------------------------------------------
# Overleaf Git Bridge Service (standalone JDK 21)
# --------------------------------------------------

FROM maven:3.9-eclipse-temurin-21 AS builder

WORKDIR /build

COPY pom.xml .
RUN --mount=type=cache,target=/root/.m2 \
    mvn -B -q dependency:go-offline

COPY src/main ./src/main
COPY LICENSE ./
RUN --mount=type=cache,target=/root/.m2 \
    mvn -B -DskipTests package

FROM eclipse-temurin:21-jre-noble

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && \
    apt-get install -y --no-install-recommends curl ca-certificates git && \
    groupadd --system gitbridge && \
    useradd --system --gid gitbridge --home-dir /var/lib/git-bridge --no-create-home gitbridge && \
    mkdir -p /conf /var/lib/git-bridge && \
    chown -R gitbridge:gitbridge /conf /var/lib/git-bridge

COPY --from=builder /build/target/writelatex-git-bridge-1.0-SNAPSHOT-jar-with-dependencies.jar /git-bridge.jar
COPY conf/envsubst_template.json /envsubst_template.json
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

ENV GIT_BRIDGE_PORT=8000 \
    GIT_BRIDGE_BIND_IP=0.0.0.0 \
    GIT_BRIDGE_ROOT_DIR=/var/lib/git-bridge \
    GIT_BRIDGE_SWAPSTORE_TYPE=noop

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${GIT_BRIDGE_PORT:-8000}/health_check" || exit 1

ENTRYPOINT ["/docker-entrypoint.sh"]
