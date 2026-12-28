# Combined Cloud Run image: TDB C++23 core + TDB-Net Java 25 server + tdb-net Next.js UI

# Stage 1: Build libtdb.so (C++23)
FROM ubuntu:24.04 AS native-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake g++-14 ninja-build && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY CMakeLists.txt ./
COPY include/ ./include/
COPY src/ ./src/
COPY main.cpp ./
COPY docs/ ./docs/
RUN find /src -exec touch {} + \
    && cmake -B build -G Ninja -DCMAKE_CXX_COMPILER=g++-14 \
    -DBUILD_TESTING=OFF -DTDB_BUILD_BENCHMARKS=OFF -DTDB_BUILD_EXAMPLES=OFF \
    && cmake --build build --target tdb_shared -j

# Stage 2: Build tdb-server.jar (Java 25)
FROM eclipse-temurin:25-jdk AS java-builder
RUN apt-get update && apt-get install -y --no-install-recommends maven && rm -rf /var/lib/apt/lists/*
WORKDIR /src/tdb-java
COPY tdb-java/ .
RUN mvn -B -DskipTests package

RUN jlink \
    --add-modules java.base,java.logging,java.sql,java.naming,java.security.jgss,jdk.crypto.ec \
    --strip-debug --no-man-pages --no-header-files --compress=zip-6 \
    --output /opt/jre-minimal

# Stage 3: Build tdb-net Next.js standalone app
FROM node:22-bookworm-slim AS web-builder
WORKDIR /src/tdb-net
COPY tdb-net/package.json tdb-net/package-lock.json ./
RUN npm ci
COPY tdb-net/ ./
ARG NEXT_PUBLIC_FIREBASE_API_KEY=""
ARG NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=""
ARG NEXT_PUBLIC_FIREBASE_PROJECT_ID=""
ARG NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=""
ARG NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=""
ARG NEXT_PUBLIC_FIREBASE_APP_ID=""
ENV NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_FIREBASE_API_KEY=${NEXT_PUBLIC_FIREBASE_API_KEY} \
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=${NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN} \
    NEXT_PUBLIC_FIREBASE_PROJECT_ID=${NEXT_PUBLIC_FIREBASE_PROJECT_ID} \
    NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=${NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET} \
    NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=${NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID} \
    NEXT_PUBLIC_FIREBASE_APP_ID=${NEXT_PUBLIC_FIREBASE_APP_ID}
RUN npm run build

# Stage 4: Combined runtime (ubuntu:24.04 + minimal jlink Java 25 JRE + Node.js 22 + libtdb.so + Next.js)
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    libstdc++6 ca-certificates && rm -rf /var/lib/apt/lists/* \
    && groupadd --system tdb && useradd --system --gid tdb --create-home tdb \
    && mkdir -p /opt/tdb/lib /data/.tdb /app \
    && chown -R tdb:tdb /opt/tdb /data /app

COPY --from=java-builder /opt/jre-minimal /opt/jre-minimal
COPY --from=web-builder /usr/local/bin/node /usr/local/bin/node
ENV PATH="/opt/jre-minimal/bin:${PATH}"

WORKDIR /opt/tdb
COPY --from=native-builder /src/build/libtdb.so /opt/tdb/lib/libtdb.so
COPY --from=java-builder /src/tdb-java/tdb-server/target/tdb-server-0.1.0-SNAPSHOT.jar /opt/tdb/tdb-server.jar

WORKDIR /app
COPY --from=web-builder /src/tdb-net/.next/standalone ./
COPY --from=web-builder /src/tdb-net/.next/static ./.next/static
COPY --from=web-builder /src/tdb-net/public ./public

COPY docker/entrypoint.sh /opt/tdb/entrypoint.sh
RUN chmod +x /opt/tdb/entrypoint.sh && chown -R tdb:tdb /opt/tdb /app /data \
    && node -v && java -version && ldd /opt/tdb/lib/libtdb.so

USER tdb

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    TDB_HOSTED=true \
    TDB_HOST=127.0.0.1 \
    TDB_PORT=9090 \
    TDB_AUTH_DIR=/data/.tdb \
    FIREBASE_PROJECT_ID=vlyxir-96a0b \
    TDB_STORAGE_BUCKET=vlyxir-96a0b.firebasestorage.app \
    PORT=8080

EXPOSE 8080
ENTRYPOINT ["/opt/tdb/entrypoint.sh"]
