package io.tinydb.server.pg;

import io.tinydb.nativebridge.CellValue;
import io.tinydb.protocol.DataType;
import io.tinydb.protocol.ProtocolMessage;
import io.tinydb.server.SchemaJsonParser;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Synthesizes PostgreSQL-compatible {@code pg_catalog.*} / {@code information_schema.*}
 * virtual views and session probes so DBeaver, DataGrip, {@code psql}, and {@code psycopg}
 * can introspect live TinyDB databases over PG Wire Protocol v3.
 */
public final class PgCatalogEmulator {

    private static final int PUBLIC_NAMESPACE_OID = 2200;
    private static final int FIRST_RELATION_OID = 16384;

    private static final Pattern CURRENT_SETTING_PATTERN =
            Pattern.compile("SELECT\\s+CURRENT_SETTING\\s*\\(\\s*'([^']+)'\\s*(?:,\\s*(?:TRUE|FALSE))?\\s*\\)",
                    Pattern.CASE_INSENSITIVE);
    private static final Pattern EQ_FILTER_PATTERN =
            Pattern.compile("\\b([a-z_][a-z0-9_.]*)\\s*=\\s*'([^']*)'", Pattern.CASE_INSENSITIVE);
    private static final Pattern EQ_NUM_FILTER_PATTERN =
            Pattern.compile("\\b([a-z_][a-z0-9_.]*)\\s*=\\s*(\\d+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern IN_FILTER_PATTERN =
            Pattern.compile("\\b([a-z_][a-z0-9_.]*)\\s+IN\\s*\\(([^)]+)\\)", Pattern.CASE_INSENSITIVE);

    private PgCatalogEmulator() {
    }

    public record CatalogResult(boolean isCommandOnly, String commandTag,
                                List<String> columns, List<List<CellValue>> rows) {
        public static CatalogResult command(String tag) {
            return new CatalogResult(true, tag, List.of(), List.of());
        }

        public static CatalogResult rows(List<String> columns, List<List<CellValue>> rows) {
            return new CatalogResult(false, "SELECT " + rows.size(), columns, rows);
        }
    }

    private record TypeEntry(int oid, String name, int len, String category) {
    }

    private static final List<TypeEntry> TINYDB_TYPES = List.of(
            new TypeEntry(PgTypeOid.BOOL, "bool", 1, "B"),
            new TypeEntry(PgTypeOid.BYTEA, "bytea", -1, "U"),
            new TypeEntry(PgTypeOid.INT8, "int8", 8, "N"),
            new TypeEntry(PgTypeOid.TEXT, "text", -1, "S"),
            new TypeEntry(PgTypeOid.TEXT, "varchar", -1, "S"),
            new TypeEntry(PgTypeOid.JSON, "json", -1, "U"),
            new TypeEntry(PgTypeOid.FLOAT8, "float8", 8, "N"),
            new TypeEntry(PgTypeOid.DATE, "date", 4, "D"),
            new TypeEntry(PgTypeOid.TIMESTAMP, "timestamp", 8, "D"),
            new TypeEntry(PgTypeOid.NUMERIC, "numeric", -1, "N"),
            new TypeEntry(PgTypeOid.UUID, "uuid", 16, "U")
    );

    public static CatalogResult tryHandle(
            String rawSql,
            String databaseName,
            Supplier<String> schemaJsonSupplier) {
        if (rawSql == null) {
            return null;
        }
        String sql = stripTrailingSemicolon(rawSql.trim());
        if (sql.isEmpty()) {
            return null;
        }
        String upper = sql.toUpperCase(Locale.ROOT);
        String normalized = upper.replaceAll("\\s+", " ");

        // 1. SET session parameters
        if (normalized.startsWith("SET ")) {
            return CatalogResult.command("SET");
        }

        // 2. Server / session probes
        if (normalized.equals("SELECT VERSION()")) {
            return singleCell("version", "PostgreSQL 15.0 (TinyDB)");
        }
        if (normalized.equals("SELECT CURRENT_DATABASE()")) {
            return singleCell("current_database", databaseName != null ? databaseName : "default");
        }
        if (normalized.equals("SELECT CURRENT_SCHEMA()")) {
            return singleCell("current_schema", "public");
        }
        if (normalized.startsWith("SELECT CURRENT_SCHEMAS(")) {
            return singleCell("current_schemas", "{public}");
        }
        if (normalized.startsWith("SHOW ")) {
            String setting = normalized.substring(5).trim();
            String val = lookupSetting(setting);
            if (val != null) {
                return singleCell(setting.toLowerCase(Locale.ROOT), val);
            }
        }
        Matcher csMatcher = CURRENT_SETTING_PATTERN.matcher(sql);
        if (csMatcher.matches()) {
            String val = lookupSetting(csMatcher.group(1));
            if (val != null) {
                return singleCell("current_setting", val);
            }
        }

        // 3. Namespace / schema queries
        if (normalized.contains("PG_CATALOG.PG_NAMESPACE") || normalized.contains(" PG_NAMESPACE")) {
            return handlePgNamespace(sql);
        }
        if (normalized.contains("INFORMATION_SCHEMA.SCHEMATA")) {
            return handleInformationSchemaSchemata(databaseName);
        }

        // 4. Tables & views
        if (normalized.contains("INFORMATION_SCHEMA.TABLES")) {
            return handleInformationSchemaTables(sql, databaseName, loadSchema(schemaJsonSupplier));
        }
        if (normalized.contains("PG_CATALOG.PG_TABLES") || normalized.contains(" PG_TABLES")) {
            return handlePgTables(sql, loadSchema(schemaJsonSupplier));
        }
        if (normalized.contains("PG_CATALOG.PG_CLASS") || normalized.contains(" PG_CLASS")) {
            return handlePgClass(sql, loadSchema(schemaJsonSupplier));
        }

        // 5. Columns
        if (normalized.contains("INFORMATION_SCHEMA.COLUMNS")) {
            return handleInformationSchemaColumns(sql, databaseName, loadSchema(schemaJsonSupplier));
        }
        if (normalized.contains("PG_CATALOG.PG_ATTRIBUTE") || normalized.contains(" PG_ATTRIBUTE")) {
            return handlePgAttribute(sql, loadSchema(schemaJsonSupplier));
        }

        // 6. Types
        if (normalized.contains("PG_CATALOG.PG_TYPE") || normalized.contains(" PG_TYPE")) {
            return handlePgType();
        }

        // 7. Indexes
        if (normalized.contains("PG_CATALOG.PG_INDEXES") || normalized.contains(" PG_INDEXES")) {
            return handlePgIndexes(sql, loadSchema(schemaJsonSupplier));
        }
        if (normalized.contains("PG_CATALOG.PG_INDEX") || normalized.contains(" PG_INDEX")) {
            return handlePgIndex(loadSchema(schemaJsonSupplier));
        }

        return null;
    }

    private static ProtocolMessage.SchemaInfoResponse loadSchema(Supplier<String> supplier) {
        String json = supplier != null ? supplier.get() : "{}";
        return SchemaJsonParser.parse(json, "", false, 0L);
    }

    private static CatalogResult handlePgNamespace(String sql) {
        Map<String, String> eq = extractStringFilters(sql);
        String nspFilter = filterValue(eq, "nspname");
        List<String> cols = List.of("oid", "nspname", "nspowner");
        List<List<CellValue>> rows = new ArrayList<>();
        if (nspFilter == null || nspFilter.equalsIgnoreCase("public")) {
            rows.add(List.of(
                    new CellValue.IntVal(PUBLIC_NAMESPACE_OID),
                    new CellValue.StringVal("public"),
                    new CellValue.IntVal(10)
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handleInformationSchemaSchemata(String dbName) {
        return CatalogResult.rows(
                List.of("catalog_name", "schema_name", "schema_owner"),
                List.of(List.of(
                        new CellValue.StringVal(dbName != null ? dbName : "default"),
                        new CellValue.StringVal("public"),
                        new CellValue.StringVal("tdb")
                ))
        );
    }

    private static CatalogResult handleInformationSchemaTables(
            String sql, String dbName, ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, String> eq = extractStringFilters(sql);
        String schemaFilter = filterValue(eq, "table_schema");
        String nameFilter = filterValue(eq, "table_name");
        String typeFilter = filterValue(eq, "table_type");
        List<String> cols = List.of("table_catalog", "table_schema", "table_name", "table_type");
        List<List<CellValue>> rows = new ArrayList<>();
        if (schemaFilter != null && !schemaFilter.equalsIgnoreCase("public")) {
            return CatalogResult.rows(cols, rows);
        }
        String cat = dbName != null ? dbName : "default";
        for (ProtocolMessage.TableSchema t : schema.tables()) {
            if (nameFilter != null && !t.name().equalsIgnoreCase(nameFilter)) continue;
            if (typeFilter != null && !"BASE TABLE".equalsIgnoreCase(typeFilter)) continue;
            rows.add(List.of(
                    new CellValue.StringVal(cat),
                    new CellValue.StringVal("public"),
                    new CellValue.StringVal(t.name()),
                    new CellValue.StringVal("BASE TABLE")
            ));
        }
        for (ProtocolMessage.ViewSchema v : schema.views()) {
            if (nameFilter != null && !v.name().equalsIgnoreCase(nameFilter)) continue;
            if (typeFilter != null && !"VIEW".equalsIgnoreCase(typeFilter)) continue;
            rows.add(List.of(
                    new CellValue.StringVal(cat),
                    new CellValue.StringVal("public"),
                    new CellValue.StringVal(v.name()),
                    new CellValue.StringVal("VIEW")
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handlePgTables(String sql, ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, String> eq = extractStringFilters(sql);
        String schemaFilter = filterValue(eq, "schemaname");
        String nameFilter = filterValue(eq, "tablename");
        List<String> cols = List.of("schemaname", "tablename", "tableowner");
        List<List<CellValue>> rows = new ArrayList<>();
        if (schemaFilter != null && !schemaFilter.equalsIgnoreCase("public")) {
            return CatalogResult.rows(cols, rows);
        }
        for (ProtocolMessage.TableSchema t : schema.tables()) {
            if (nameFilter != null && !t.name().equalsIgnoreCase(nameFilter)) continue;
            rows.add(List.of(
                    new CellValue.StringVal("public"),
                    new CellValue.StringVal(t.name()),
                    new CellValue.StringVal("tdb")
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handlePgClass(String sql, ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, String> eq = extractStringFilters(sql);
        Map<String, List<String>> inFilters = extractInFilters(sql);
        String relNameFilter = filterValue(eq, "relname");
        String relKindFilter = filterValue(eq, "relkind");
        List<String> relKindIn = inFilters.get("relkind");

        List<String> cols = List.of("oid", "relname", "relnamespace", "relkind", "relowner");
        List<List<CellValue>> rows = new ArrayList<>();
        int idx = 0;
        for (ProtocolMessage.TableSchema t : schema.tables()) {
            int oid = FIRST_RELATION_OID + idx++;
            if (relNameFilter != null && !t.name().equalsIgnoreCase(relNameFilter)) continue;
            if (relKindFilter != null && !"r".equalsIgnoreCase(relKindFilter)) continue;
            if (relKindIn != null && !relKindIn.contains("r")) continue;
            rows.add(List.of(
                    new CellValue.IntVal(oid),
                    new CellValue.StringVal(t.name()),
                    new CellValue.IntVal(PUBLIC_NAMESPACE_OID),
                    new CellValue.StringVal("r"),
                    new CellValue.IntVal(10)
            ));
        }
        for (ProtocolMessage.ViewSchema v : schema.views()) {
            int oid = FIRST_RELATION_OID + idx++;
            if (relNameFilter != null && !v.name().equalsIgnoreCase(relNameFilter)) continue;
            if (relKindFilter != null && !"v".equalsIgnoreCase(relKindFilter)) continue;
            if (relKindIn != null && !relKindIn.contains("v")) continue;
            rows.add(List.of(
                    new CellValue.IntVal(oid),
                    new CellValue.StringVal(v.name()),
                    new CellValue.IntVal(PUBLIC_NAMESPACE_OID),
                    new CellValue.StringVal("v"),
                    new CellValue.IntVal(10)
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handleInformationSchemaColumns(
            String sql, String dbName, ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, String> eq = extractStringFilters(sql);
        String schemaFilter = filterValue(eq, "table_schema");
        String tableFilter = filterValue(eq, "table_name");
        List<String> cols = List.of(
                "table_catalog", "table_schema", "table_name",
                "column_name", "ordinal_position", "is_nullable", "data_type");
        List<List<CellValue>> rows = new ArrayList<>();
        if (schemaFilter != null && !schemaFilter.equalsIgnoreCase("public")) {
            return CatalogResult.rows(cols, rows);
        }
        String cat = dbName != null ? dbName : "default";
        for (ProtocolMessage.TableSchema t : schema.tables()) {
            if (tableFilter != null && !t.name().equalsIgnoreCase(tableFilter)) continue;
            int ordinal = 1;
            for (ProtocolMessage.ColumnSchema c : t.columns()) {
                rows.add(List.of(
                        new CellValue.StringVal(cat),
                        new CellValue.StringVal("public"),
                        new CellValue.StringVal(t.name()),
                        new CellValue.StringVal(c.name()),
                        new CellValue.IntVal(ordinal++),
                        new CellValue.StringVal(c.nullable() ? "YES" : "NO"),
                        new CellValue.StringVal(pgDataTypeName(c.type()))
                ));
            }
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handlePgAttribute(
            String sql, ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, Long> numFilters = extractNumericFilters(sql);
        Long relOidFilter = numFilters.get("attrelid");
        List<String> cols = List.of("attrelid", "attname", "atttypid", "attnum", "attnotnull", "attisdropped");
        List<List<CellValue>> rows = new ArrayList<>();
        int idx = 0;
        for (ProtocolMessage.TableSchema t : schema.tables()) {
            int oid = FIRST_RELATION_OID + idx++;
            if (relOidFilter != null && relOidFilter.intValue() != oid) continue;
            int attnum = 1;
            for (ProtocolMessage.ColumnSchema c : t.columns()) {
                rows.add(List.of(
                        new CellValue.IntVal(oid),
                        new CellValue.StringVal(c.name()),
                        new CellValue.IntVal(pgTypeOidForDataType(c.type())),
                        new CellValue.IntVal(attnum++),
                        new CellValue.BoolVal(!c.nullable()),
                        new CellValue.BoolVal(false)
                ));
            }
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handlePgType() {
        List<String> cols = List.of("oid", "typname", "typnamespace", "typlen", "typcategory");
        List<List<CellValue>> rows = new ArrayList<>(TINYDB_TYPES.size());
        for (TypeEntry te : TINYDB_TYPES) {
            rows.add(List.of(
                    new CellValue.IntVal(te.oid()),
                    new CellValue.StringVal(te.name()),
                    new CellValue.IntVal(11), // pg_catalog namespace
                    new CellValue.IntVal(te.len()),
                    new CellValue.StringVal(te.category())
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handlePgIndexes(String sql, ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, String> eq = extractStringFilters(sql);
        String tableFilter = filterValue(eq, "tablename");
        List<String> cols = List.of("schemaname", "tablename", "indexname", "indexdef");
        List<List<CellValue>> rows = new ArrayList<>();
        for (ProtocolMessage.IndexSchema ix : schema.indexes()) {
            if (tableFilter != null && !ix.tableName().equalsIgnoreCase(tableFilter)) continue;
            String def = (ix.unique() ? "CREATE UNIQUE INDEX " : "CREATE INDEX ")
                    + ix.name() + " ON public." + ix.tableName() + " (" + ix.columnName() + ")";
            rows.add(List.of(
                    new CellValue.StringVal("public"),
                    new CellValue.StringVal(ix.tableName()),
                    new CellValue.StringVal(ix.name()),
                    new CellValue.StringVal(def)
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static CatalogResult handlePgIndex(ProtocolMessage.SchemaInfoResponse schema) {
        Map<String, Integer> tableOids = new LinkedHashMap<>();
        int idx = 0;
        for (ProtocolMessage.TableSchema t : schema.tables()) {
            tableOids.put(t.name(), FIRST_RELATION_OID + idx++);
        }
        List<String> cols = List.of("indexrelid", "indrelid", "indisunique", "indisprimary");
        List<List<CellValue>> rows = new ArrayList<>();
        int ixOid = 32768;
        for (ProtocolMessage.IndexSchema ix : schema.indexes()) {
            int tableOid = tableOids.getOrDefault(ix.tableName(), FIRST_RELATION_OID);
            boolean isPk = ix.name().toLowerCase(Locale.ROOT).contains("pk")
                    || ix.name().toLowerCase(Locale.ROOT).contains("primary");
            rows.add(List.of(
                    new CellValue.IntVal(ixOid++),
                    new CellValue.IntVal(tableOid),
                    new CellValue.BoolVal(ix.unique()),
                    new CellValue.BoolVal(isPk)
            ));
        }
        return CatalogResult.rows(cols, rows);
    }

    private static String lookupSetting(String rawName) {
        String key = rawName.trim().toLowerCase(Locale.ROOT).replace("'", "");
        return switch (key) {
            case "server_version" -> "15.0 (TinyDB)";
            case "server_version_num" -> "150000";
            case "transaction_isolation", "transaction isolation level" -> "serializable";
            case "standard_conforming_strings" -> "on";
            case "max_identifier_length" -> "63";
            case "search_path" -> "public";
            case "client_encoding" -> "UTF8";
            default -> null;
        };
    }

    private static String pgDataTypeName(DataType dt) {
        return switch (dt) {
            case INT64 -> "bigint";
            case DOUBLE -> "double precision";
            case VARCHAR -> "character varying";
            case BOOL -> "boolean";
            case BLOB -> "bytea";
            case TIMESTAMP -> "timestamp without time zone";
            case DATE -> "date";
            case JSON -> "json";
            case NUMERIC -> "numeric";
            case UUID -> "uuid";
            case NULL -> "text";
        };
    }

    private static int pgTypeOidForDataType(DataType dt) {
        return switch (dt) {
            case INT64 -> PgTypeOid.INT8;
            case DOUBLE -> PgTypeOid.FLOAT8;
            case VARCHAR, NULL -> PgTypeOid.TEXT;
            case BOOL -> PgTypeOid.BOOL;
            case BLOB -> PgTypeOid.BYTEA;
            case TIMESTAMP -> PgTypeOid.TIMESTAMP;
            case DATE -> PgTypeOid.DATE;
            case JSON -> PgTypeOid.JSON;
            case NUMERIC -> PgTypeOid.NUMERIC;
            case UUID -> PgTypeOid.UUID;
        };
    }

    private static CatalogResult singleCell(String col, String val) {
        return CatalogResult.rows(List.of(col), List.of(List.of(new CellValue.StringVal(val))));
    }

    private static String stripTrailingSemicolon(String sql) {
        String s = sql;
        while (s.endsWith(";")) {
            s = s.substring(0, s.length() - 1).trim();
        }
        return s;
    }

    private static Map<String, String> extractStringFilters(String sql) {
        Map<String, String> out = new LinkedHashMap<>();
        Matcher m = EQ_FILTER_PATTERN.matcher(sql);
        while (m.find()) {
            String col = m.group(1).toLowerCase(Locale.ROOT);
            int dot = col.lastIndexOf('.');
            if (dot >= 0) col = col.substring(dot + 1);
            out.put(col, m.group(2));
        }
        return out;
    }

    private static Map<String, Long> extractNumericFilters(String sql) {
        Map<String, Long> out = new LinkedHashMap<>();
        Matcher m = EQ_NUM_FILTER_PATTERN.matcher(sql);
        while (m.find()) {
            String col = m.group(1).toLowerCase(Locale.ROOT);
            int dot = col.lastIndexOf('.');
            if (dot >= 0) col = col.substring(dot + 1);
            out.put(col, Long.parseLong(m.group(2)));
        }
        return out;
    }

    private static Map<String, List<String>> extractInFilters(String sql) {
        Map<String, List<String>> out = new LinkedHashMap<>();
        Matcher m = IN_FILTER_PATTERN.matcher(sql);
        while (m.find()) {
            String col = m.group(1).toLowerCase(Locale.ROOT);
            int dot = col.lastIndexOf('.');
            if (dot >= 0) col = col.substring(dot + 1);
            String listRaw = m.group(2);
            List<String> vals = new ArrayList<>();
            for (String part : listRaw.split(",")) {
                String cleaned = part.trim().replace("'", "").toLowerCase(Locale.ROOT);
                if (!cleaned.isEmpty()) vals.add(cleaned);
            }
            out.put(col, vals);
        }
        return out;
    }

    private static String filterValue(Map<String, String> filters, String key) {
        return filters.get(key.toLowerCase(Locale.ROOT));
    }
}
