package io.tinydb.server.pg;

import io.tinydb.server.ServerConfig;
import io.tinydb.server.TinyDBServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PgWireServerTest {

    @TempDir
    Path tempDir;

    private record PgMsg(char tag, byte[] body) {
    }

    private static PgMsg readMsg(DataInputStream in) throws IOException {
        char tag = (char) in.readUnsignedByte();
        int len = in.readInt();
        byte[] body = (len > 4) ? in.readNBytes(len - 4) : new byte[0];
        return new PgMsg(tag, body);
    }

    private static void writeMsg(DataOutputStream out, char tag, byte[] body) throws IOException {
        out.writeByte(tag);
        out.writeInt(4 + body.length);
        out.write(body);
        out.flush();
    }

    private static void writeCString(ByteArrayOutputStream baos, String s) {
        byte[] b = s.getBytes(StandardCharsets.UTF_8);
        baos.write(b, 0, b.length);
        baos.write(0);
    }

    @Test
    void startupSimpleQueryExtendedQueryTransactionsAndTerminate() throws Exception {
        Path dbPath = tempDir.resolve("pg_wire.db");
        try (TinyDBServer backend = TinyDBServer.open(dbPath, ServerConfig.onPort(0));
             PgWireServer pg = new PgWireServer(backend, "127.0.0.1", 0, 16, 15_000)) {
            backend.start();
            pg.start();

            try (Socket socket = new Socket("127.0.0.1", pg.port())) {
                socket.setSoTimeout(10_000);
                DataInputStream in = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
                DataOutputStream out = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()));

                // 1. SSLRequest -> 'N'
                out.writeInt(8);
                out.writeInt(PgWireCodec.SSL_REQUEST_CODE);
                out.flush();
                assertEquals('N', (char) in.readUnsignedByte());

                // 2. Startup v3.0
                ByteArrayOutputStream startup = new ByteArrayOutputStream();
                writeCString(startup, "user");
                writeCString(startup, "postgres");
                writeCString(startup, "database");
                writeCString(startup, "default");
                startup.write(0);
                byte[] sb = startup.toByteArray();
                out.writeInt(8 + sb.length);
                out.writeInt(PgWireCodec.PROTOCOL_V3_CODE);
                out.write(sb);
                out.flush();

                // Read until ReadyForQuery ('Z')
                boolean sawAuthOk = false;
                boolean sawVersion = false;
                while (true) {
                    PgMsg m = readMsg(in);
                    if (m.tag() == 'R') {
                        sawAuthOk = true;
                    } else if (m.tag() == 'S') {
                        String s = new String(m.body(), StandardCharsets.UTF_8);
                        if (s.contains("server_version")) {
                            sawVersion = true;
                        }
                    } else if (m.tag() == 'Z') {
                        assertEquals('I', (char) m.body()[0]);
                        break;
                    }
                }
                assertTrue(sawAuthOk);
                assertTrue(sawVersion);

                // 3. psql startup probes (SET client_encoding & SELECT version())
                sendSimpleQuery(out, "SET client_encoding TO 'UTF8'");
                assertEquals('C', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                sendSimpleQuery(out, "SELECT version()");
                assertEquals('T', readMsg(in).tag());
                PgMsg verRow = readMsg(in);
                assertEquals('D', verRow.tag());
                assertTrue(new String(verRow.body(), StandardCharsets.UTF_8).contains("TinyDB"));
                assertEquals('C', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                // 4. Simple Query: CREATE TABLE, BEGIN, INSERT, COMMIT
                sendSimpleQuery(out, "CREATE TABLE pg_items (id INT PRIMARY KEY, name VARCHAR, ok BOOL)");
                assertEquals('C', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                sendSimpleQuery(out, "BEGIN");
                assertEquals('C', readMsg(in).tag());
                assertEquals('T', (char) readMsg(in).body()[0]); // inside txn

                sendSimpleQuery(out, "INSERT INTO pg_items VALUES (1, 'alpha', TRUE)");
                assertEquals('C', readMsg(in).tag());
                assertEquals('T', (char) readMsg(in).body()[0]);

                sendSimpleQuery(out, "COMMIT");
                assertEquals('C', readMsg(in).tag());
                assertEquals('I', (char) readMsg(in).body()[0]);

                // 5. Extended Query: Parse -> Describe -> Bind -> Execute -> Close -> Sync
                ByteArrayOutputStream parse = new ByteArrayOutputStream();
                writeCString(parse, "s1");
                writeCString(parse, "INSERT INTO pg_items VALUES ($1, $2, $3)");
                DataOutputStream pdos = new DataOutputStream(parse);
                pdos.writeShort(3);
                pdos.writeInt(PgTypeOid.INT8);
                pdos.writeInt(PgTypeOid.TEXT);
                pdos.writeInt(PgTypeOid.BOOL);
                writeMsg(out, 'P', parse.toByteArray());

                ByteArrayOutputStream desc = new ByteArrayOutputStream();
                desc.write('S');
                writeCString(desc, "s1");
                writeMsg(out, 'D', desc.toByteArray());

                ByteArrayOutputStream bind = new ByteArrayOutputStream();
                writeCString(bind, "p1");
                writeCString(bind, "s1");
                DataOutputStream bdos = new DataOutputStream(bind);
                bdos.writeShort(0); // all text format
                bdos.writeShort(3); // 3 params
                byte[] p1 = "2".getBytes(StandardCharsets.UTF_8);
                bdos.writeInt(p1.length);
                bdos.write(p1);
                byte[] p2 = "beta".getBytes(StandardCharsets.UTF_8);
                bdos.writeInt(p2.length);
                bdos.write(p2);
                byte[] p3 = "f".getBytes(StandardCharsets.UTF_8);
                bdos.writeInt(p3.length);
                bdos.write(p3);
                bdos.writeShort(0); // default text results
                writeMsg(out, 'B', bind.toByteArray());

                ByteArrayOutputStream exec = new ByteArrayOutputStream();
                writeCString(exec, "p1");
                new DataOutputStream(exec).writeInt(0);
                writeMsg(out, 'E', exec.toByteArray());

                ByteArrayOutputStream close = new ByteArrayOutputStream();
                close.write('S');
                writeCString(close, "s1");
                writeMsg(out, 'C', close.toByteArray());

                writeMsg(out, 'S', new byte[0]);

                List<Character> tags = new ArrayList<>();
                while (true) {
                    PgMsg m = readMsg(in);
                    tags.add(m.tag());
                    if (m.tag() == 'Z') break;
                }
                assertEquals(List.of('1', 't', 'n', '2', 'C', '3', 'Z'), tags);

                // Verify both rows via Simple Query SELECT
                sendSimpleQuery(out, "SELECT id, name, ok FROM pg_items ORDER BY id ASC");
                assertEquals('T', readMsg(in).tag());
                assertEquals('D', readMsg(in).tag());
                assertEquals('D', readMsg(in).tag());
                PgMsg done = readMsg(in);
                assertEquals('C', done.tag());
                assertTrue(new String(done.body(), StandardCharsets.UTF_8).startsWith("SELECT 2"));
                assertEquals('Z', readMsg(in).tag());

                // 6. Extended Query error skips messages until Sync ('S')
                ByteArrayOutputStream badParse = new ByteArrayOutputStream();
                writeCString(badParse, "bad");
                writeCString(badParse, "NOT VALID SQL");
                new DataOutputStream(badParse).writeShort(0);
                writeMsg(out, 'P', badParse.toByteArray());
                writeMsg(out, 'E', new byte[]{0, 0, 0, 0, 0}); // skipped due to error state
                writeMsg(out, 'S', new byte[0]);
                assertEquals('E', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                // 7. Terminate ('X')
                writeMsg(out, 'X', new byte[0]);
            }
        }
    }

    @Test
    void pgCatalogAndInformationSchemaProbesWorkOverSimpleAndExtendedQuery() throws Exception {
        Path dbPath = tempDir.resolve("catalog_demo.db");
        try (TinyDBServer backend = TinyDBServer.open(dbPath, ServerConfig.onPort(0));
             PgWireServer pg = new PgWireServer(backend, "127.0.0.1", 0, 16, 15_000)) {
            backend.start();
            pg.start();

            try (Socket socket = new Socket("127.0.0.1", pg.port())) {
                socket.setSoTimeout(10_000);
                DataInputStream in = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
                DataOutputStream out = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()));

                ByteArrayOutputStream startup = new ByteArrayOutputStream();
                writeCString(startup, "user");
                writeCString(startup, "postgres");
                writeCString(startup, "database");
                writeCString(startup, "catalog_demo.db");
                startup.write(0);
                byte[] sb = startup.toByteArray();
                out.writeInt(8 + sb.length);
                out.writeInt(PgWireCodec.PROTOCOL_V3_CODE);
                out.write(sb);
                out.flush();
                while (readMsg(in).tag() != 'Z') {
                    // drain startup
                }

                // Session probes
                sendSimpleQuery(out, "SET search_path TO public");
                assertEquals('C', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                List<String> curDb = querySingleColumnSimple(in, out, "SELECT current_database()");
                assertEquals(List.of("catalog_demo.db"), curDb);

                List<String> curSchema = querySingleColumnSimple(in, out, "SELECT current_schema()");
                assertEquals(List.of("public"), curSchema);

                List<String> ver = querySingleColumnSimple(in, out, "SHOW server_version");
                assertTrue(ver.get(0).contains("TinyDB"));

                // Create table + view
                sendSimpleQuery(out, "CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR NOT NULL)");
                assertEquals('C', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                sendSimpleQuery(out, "CREATE VIEW active_users AS SELECT id, email FROM users");
                assertEquals('C', readMsg(in).tag());
                assertEquals('Z', readMsg(in).tag());

                // information_schema.tables (both table and view)
                String tablesRows = queryAllRowsTextSimple(in, out,
                        "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'public'");
                assertTrue(tablesRows.contains("users"));
                assertTrue(tablesRows.contains("BASE TABLE"));
                assertTrue(tablesRows.contains("active_users"));
                assertTrue(tablesRows.contains("VIEW"));

                // information_schema.columns
                String colsRows = queryAllRowsTextSimple(in, out,
                        "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'users'");
                assertTrue(colsRows.contains("id"));
                assertTrue(colsRows.contains("bigint"));
                assertTrue(colsRows.contains("email"));
                assertTrue(colsRows.contains("character varying"));
                assertTrue(colsRows.contains("NO"));

                // pg_catalog.pg_namespace, pg_class, pg_attribute, pg_type
                assertTrue(queryAllRowsTextSimple(in, out, "SELECT * FROM pg_catalog.pg_namespace").contains("public"));
                String pgClass = queryAllRowsTextSimple(in, out, "SELECT oid, relname, relkind FROM pg_catalog.pg_class");
                assertTrue(pgClass.contains("users"));
                assertTrue(pgClass.contains("active_users"));
                assertTrue(queryAllRowsTextSimple(in, out, "SELECT attname FROM pg_catalog.pg_attribute").contains("email"));
                assertTrue(queryAllRowsTextSimple(in, out, "SELECT oid, typname FROM pg_catalog.pg_type").contains("numeric"));

                // Extended query path for pg_catalog metadata (used by JDBC / DataGrip / DBeaver)
                ByteArrayOutputStream parse = new ByteArrayOutputStream();
                writeCString(parse, "cat_s1");
                writeCString(parse, "SELECT oid, relname FROM pg_catalog.pg_class WHERE relkind = 'r'");
                new DataOutputStream(parse).writeShort(0);
                writeMsg(out, 'P', parse.toByteArray());

                ByteArrayOutputStream bind = new ByteArrayOutputStream();
                writeCString(bind, "cat_p1");
                writeCString(bind, "cat_s1");
                DataOutputStream bdos = new DataOutputStream(bind);
                bdos.writeShort(0);
                bdos.writeShort(0);
                bdos.writeShort(0);
                writeMsg(out, 'B', bind.toByteArray());

                ByteArrayOutputStream exec = new ByteArrayOutputStream();
                writeCString(exec, "cat_p1");
                new DataOutputStream(exec).writeInt(0);
                writeMsg(out, 'E', exec.toByteArray());

                writeMsg(out, 'S', new byte[0]);

                boolean sawRowDesc = false;
                boolean sawUsers = false;
                while (true) {
                    PgMsg m = readMsg(in);
                    if (m.tag() == 'T') sawRowDesc = true;
                    if (m.tag() == 'D' && new String(m.body(), StandardCharsets.UTF_8).contains("users")) {
                        sawUsers = true;
                    }
                    if (m.tag() == 'Z') break;
                }
                assertTrue(sawRowDesc);
                assertTrue(sawUsers);

                writeMsg(out, 'X', new byte[0]);
            }
        }
    }

    private static List<String> querySingleColumnSimple(DataInputStream in, DataOutputStream out, String sql)
            throws IOException {
        sendSimpleQuery(out, sql);
        assertEquals('T', readMsg(in).tag());
        List<String> values = new ArrayList<>();
        while (true) {
            PgMsg m = readMsg(in);
            if (m.tag() == 'D') {
                DataInputStream dis = new DataInputStream(new java.io.ByteArrayInputStream(m.body()));
                dis.readShort(); // numCols
                int len = dis.readInt();
                values.add(len < 0 ? null : new String(dis.readNBytes(len), StandardCharsets.UTF_8));
            } else if (m.tag() == 'Z') {
                break;
            }
        }
        return values;
    }

    private static String queryAllRowsTextSimple(DataInputStream in, DataOutputStream out, String sql)
            throws IOException {
        sendSimpleQuery(out, sql);
        assertEquals('T', readMsg(in).tag());
        StringBuilder sb = new StringBuilder();
        while (true) {
            PgMsg m = readMsg(in);
            if (m.tag() == 'D') {
                sb.append(new String(m.body(), StandardCharsets.UTF_8)).append('\n');
            } else if (m.tag() == 'Z') {
                break;
            }
        }
        return sb.toString();
    }

    private static void sendSimpleQuery(DataOutputStream out, String sql) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        writeCString(baos, sql);
        writeMsg(out, 'Q', baos.toByteArray());
    }
}
