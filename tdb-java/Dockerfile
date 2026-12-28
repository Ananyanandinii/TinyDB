# Multi-stage build for the shippable TDB-Net Java service
FROM ubuntu:24.04 AS native-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake g++-14 ninja-build && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN cmake -B build -G Ninja -DCMAKE_CXX_COMPILER=g++-14 -DBUILD_TESTING=OFF -DTDB_BUILD_BENCHMARKS=OFF -DTDB_BUILD_EXAMPLES=OFF \
    && cmake --build build --target tdb_shared -j

FROM maven:3.9.9-eclipse-temurin-25 AS java-builder
WORKDIR /src/tdb-java
COPY tdb-java/ .
RUN mvn -B -DskipTests package

FROM eclipse-temurin:25-jre
RUN groupadd --system tdb && useradd --system --gid tdb --create-home tdb \
    && mkdir -p /opt/tdb/lib /data && chown -R tdb:tdb /opt/tdb /data
WORKDIR /opt/tdb
COPY --from=native-builder /src/build/libtdb.so /opt/tdb/lib/libtdb.so
COPY --from=java-builder /src/tdb-java/tdb-server/target/tdb-server-0.1.0-SNAPSHOT.jar /opt/tdb/tdb-server.jar
USER tdb
VOLUME ["/data"]
EXPOSE 9090
ENTRYPOINT ["java", "--enable-native-access=ALL-UNNAMED", "-jar", "/opt/tdb/tdb-server.jar"]
CMD ["--db", "/data/tdb.db", "--host", "0.0.0.0", "--port", "9090"]
